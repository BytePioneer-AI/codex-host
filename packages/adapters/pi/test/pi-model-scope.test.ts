import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";

import { describe, expect, it } from "vitest";

import type { PiNativeModel } from "../src/pi-model-catalog.js";
import { filterPiModelsByScope, readPiEnabledModelPatterns } from "../src/pi-model-scope.js";

const models: PiNativeModel[] = [
  { provider: "google-ai-ultra", id: "gemini-4-carbon", reasoning: true },
  { provider: "google-ai-ultra", id: "gemini-4-neon", reasoning: true },
  { provider: "zai-coding-cn", id: "glm-5.4", reasoning: true },
  { provider: "zai-coding-cn", id: "glm-5.3", reasoning: true },
];

function labels(entries: readonly PiNativeModel[]): string[] {
  return entries.map(({ provider, id }) => `${provider}/${id}`);
}

describe("filterPiModelsByScope", () => {
  it("returns every Model when no scope is configured", () => {
    expect(filterPiModelsByScope(models, undefined)).toEqual(models);
    expect(filterPiModelsByScope(models, [])).toEqual(models);
  });

  it("matches exact provider/model and bare model IDs", () => {
    expect(labels(filterPiModelsByScope(models, ["google-ai-ultra/gemini-4-neon"]))).toEqual([
      "google-ai-ultra/gemini-4-neon",
    ]);
    expect(labels(filterPiModelsByScope(models, ["glm-5.4"]))).toEqual(["zai-coding-cn/glm-5.4"]);
  });

  it("matches glob and fuzzy patterns with optional thinking suffixes", () => {
    expect(labels(filterPiModelsByScope(models, ["google-ai-ultra/*"]))).toEqual([
      "google-ai-ultra/gemini-4-carbon",
      "google-ai-ultra/gemini-4-neon",
    ]);
    expect(labels(filterPiModelsByScope(models, ["*neon"]))).toEqual([
      "google-ai-ultra/gemini-4-neon",
    ]);
    expect(labels(filterPiModelsByScope(models, ["glm-5.4:high"]))).toEqual([
      "zai-coding-cn/glm-5.4",
    ]);
  });

  it("resolves exact non-glob matches across the full pool before falling back to fuzzy matching", () => {
    const overlapping: PiNativeModel[] = [
      { provider: "openai", id: "gpt-5", reasoning: true },
      { provider: "openai", id: "gpt-5-mini", reasoning: true },
      { provider: "openai", id: "o3", reasoning: true },
      { provider: "openai", id: "o3-pro", reasoning: true },
      { provider: "anthropic", id: "claude-sonnet-4-5", reasoning: true },
      { provider: "anthropic", id: "claude-sonnet-4-5-20250929", reasoning: true },
    ];
    expect(labels(filterPiModelsByScope(overlapping, ["openai/gpt-5"]))).toEqual(["openai/gpt-5"]);
    expect(labels(filterPiModelsByScope(overlapping, ["gpt-5"]))).toEqual(["openai/gpt-5"]);
    expect(
      labels(filterPiModelsByScope(overlapping, ["openai/o3:high", "anthropic/claude-sonnet-4-5"])),
    ).toEqual(["openai/o3", "anthropic/claude-sonnet-4-5"]);
    expect(labels(filterPiModelsByScope(overlapping, ["gpt-5-m"]))).toEqual(["openai/gpt-5-mini"]);
  });

  it("preserves the full native entry for an out-of-scope current Model", () => {
    const pool: PiNativeModel[] = [
      {
        provider: "openai-codex",
        id: "gpt-5.4",
        reasoning: true,
        api: "openai-codex-responses",
      },
      { provider: "zai-coding-cn", id: "glm-5.4", reasoning: true },
      { provider: "zai-coding-cn", id: "glm-5.3", reasoning: true },
    ];
    expect(
      filterPiModelsByScope(pool, ["zai-coding-cn/glm-5.4"], {
        provider: "openai-codex",
        id: "gpt-5.4",
      }),
    ).toEqual([
      {
        provider: "openai-codex",
        id: "gpt-5.4",
        reasoning: true,
        api: "openai-codex-responses",
      },
      { provider: "zai-coding-cn", id: "glm-5.4", reasoning: true },
    ]);
    expect(
      filterPiModelsByScope(pool, ["missing/model"], {
        provider: "openai-codex",
        id: "gpt-5.4",
      }),
    ).toEqual(pool);
  });

  it("falls back to every Model when no pattern resolves", () => {
    expect(filterPiModelsByScope(models, ["missing/model"])).toEqual(models);
  });
});

describe("readPiEnabledModelPatterns", () => {
  it("reads user-level enabledModels, expands ~, and drops blank entries", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pi-model-scope-"));
    const agentDirectory = path.join(root, "custom-agent");
    try {
      await mkdir(agentDirectory, { recursive: true });
      await writeFile(
        path.join(agentDirectory, "settings.json"),
        JSON.stringify({ enabledModels: [" zai-coding-cn/glm-5.4 ", "", "google-ai-ultra/*"] }),
      );
      await expect(
        readPiEnabledModelPatterns({ PI_CODING_AGENT_DIR: agentDirectory }),
      ).resolves.toEqual(["zai-coding-cn/glm-5.4", "google-ai-ultra/*"]);
      await expect(
        readPiEnabledModelPatterns({
          HOME: root,
          USERPROFILE: root,
          PI_CODING_AGENT_DIR: "~/custom-agent",
        }),
      ).resolves.toEqual(["zai-coding-cn/glm-5.4", "google-ai-ultra/*"]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("ignores missing, empty, and malformed settings", async () => {
    const root = await mkdtemp(path.join(tmpdir(), "pi-model-scope-"));
    const agentDirectory = path.join(root, "agent");
    try {
      await mkdir(agentDirectory, { recursive: true });
      await expect(
        readPiEnabledModelPatterns({ PI_CODING_AGENT_DIR: agentDirectory }),
      ).resolves.toBeUndefined();
      await writeFile(
        path.join(agentDirectory, "settings.json"),
        JSON.stringify({ enabledModels: [] }),
      );
      await expect(
        readPiEnabledModelPatterns({ PI_CODING_AGENT_DIR: agentDirectory }),
      ).resolves.toBeUndefined();
      await writeFile(
        path.join(agentDirectory, "settings.json"),
        JSON.stringify({ enabledModels: "bad" }),
      );
      await expect(
        readPiEnabledModelPatterns({ PI_CODING_AGENT_DIR: agentDirectory }),
      ).resolves.toBeUndefined();
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
