import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import type { PiNativeModel, PiNativeModelRef } from "./pi-model-catalog.js";

const PI_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function expandDirectory(value: string, home: string): string {
  return path.resolve(
    value === "~"
      ? home
      : value.startsWith(`~${path.sep}`) || value.startsWith("~/")
        ? path.join(home, value.slice(2))
        : value,
  );
}

function agentDirectory(environment: NodeJS.ProcessEnv): string | undefined {
  const home =
    (process.platform === "win32"
      ? environment.USERPROFILE?.trim() || environment.HOME?.trim()
      : environment.HOME?.trim() || environment.USERPROFILE?.trim()) || os.homedir();
  const configured = environment.PI_CODING_AGENT_DIR?.trim();
  if (configured) return expandDirectory(configured, home);
  return home ? path.join(home, ".pi", "agent") : undefined;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

/** Read Pi's user-level `enabledModels`; absent, empty, or malformed settings mean no scope. */
export async function readPiEnabledModelPatterns(
  environment: NodeJS.ProcessEnv,
): Promise<readonly string[] | undefined> {
  const directory = agentDirectory(environment);
  if (!directory) return undefined;
  let document: unknown;
  try {
    const text = await readFile(path.join(directory, "settings.json"), "utf8");
    document = JSON.parse(text.replace(/^\uFEFF/u, ""));
  } catch {
    return undefined;
  }
  const settings = record(document);
  const value = settings?.enabledModels;
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) return undefined;
  const patterns = value.flatMap((entry) =>
    typeof entry === "string" && entry.trim().length > 0 ? [entry.trim()] : [],
  );
  return patterns.length > 0 ? patterns : undefined;
}

function thinkingSuffixSeparator(pattern: string): number {
  const separator = pattern.lastIndexOf(":");
  return separator > 0 && PI_THINKING_LEVELS.has(pattern.slice(separator + 1).trim())
    ? separator
    : -1;
}

function globPattern(pattern: string): RegExp | undefined {
  if (!pattern.includes("*") && !pattern.includes("?") && !pattern.includes("[")) return undefined;
  let source = "^";
  for (let index = 0; index < pattern.length; index += 1) {
    const character = pattern[index]!;
    if (character === "*") {
      source += ".*";
      continue;
    }
    if (character === "?") {
      source += ".";
      continue;
    }
    if (character === "[") {
      const close = pattern.indexOf("]", index + 1);
      if (close === -1) {
        source += "\\[";
        continue;
      }
      const content = pattern.slice(index + 1, close);
      source += `[${content.startsWith("!") ? `^${content.slice(1)}` : content}]`;
      index = close;
      continue;
    }
    source += character.replace(/[\\^$.*+?()[\]{}|]/gu, "\\$&");
  }
  source += "$";
  try {
    return new RegExp(source, "iu");
  } catch {
    return undefined;
  }
}

function resolvePatternMatches(models: readonly PiNativeModel[], pattern: string): PiNativeModel[] {
  const glob = globPattern(pattern);
  if (glob) {
    return models.filter(
      (model) => glob.test(`${model.provider}/${model.id}`) || glob.test(model.id),
    );
  }
  const comparable = pattern.toLowerCase();
  const exact = models.filter(
    (model) =>
      `${model.provider}/${model.id}`.toLowerCase() === comparable ||
      model.id.toLowerCase() === comparable,
  );
  if (exact.length > 0) return exact;
  return models.filter(
    (model) =>
      `${model.provider}/${model.id}`.toLowerCase().includes(comparable) ||
      model.id.toLowerCase().includes(comparable),
  );
}

/**
 * Filter Pi's available Models to the user's `enabledModels` scope. Pi treats an absent/empty
 * scope as "all available Models"; keep that behavior when no pattern resolves, and preserve
 * the active Model's full native entry when it falls outside the configured scope.
 */
export function filterPiModelsByScope(
  models: readonly PiNativeModel[],
  patterns: readonly string[] | undefined,
  currentModel?: Pick<PiNativeModelRef, "provider" | "id"> | null,
): PiNativeModel[] {
  if (!patterns || patterns.length === 0) return [...models];
  const matched = new Set<PiNativeModel>();
  for (const rawPattern of patterns) {
    const separator = thinkingSuffixSeparator(rawPattern);
    const pattern = separator === -1 ? rawPattern : rawPattern.slice(0, separator).trim();
    if (pattern.length === 0) continue;
    for (const model of resolvePatternMatches(models, pattern)) {
      matched.add(model);
    }
  }
  if (matched.size === 0) return [...models];
  if (currentModel) {
    for (const model of models) {
      if (model.provider === currentModel.provider && model.id === currentModel.id) {
        matched.add(model);
      }
    }
  }
  return models.filter((model) => matched.has(model));
}
