import { readFile } from "node:fs/promises";
import path from "node:path";

import type { PiNativeModel } from "./pi-model-catalog.js";

const PI_THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function agentDirectory(environment: NodeJS.ProcessEnv): string | undefined {
  const configured = environment.PI_CODING_AGENT_DIR?.trim();
  if (configured) return configured;
  const home = environment.HOME?.trim() || environment.USERPROFILE?.trim();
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

function matchesPattern(model: PiNativeModel, pattern: string): boolean {
  const providerModel = `${model.provider}/${model.id}`;
  const comparable = pattern.toLowerCase();
  if (providerModel.toLowerCase() === comparable || model.id.toLowerCase() === comparable)
    return true;
  const glob = globPattern(pattern);
  if (glob) return glob.test(providerModel) || glob.test(model.id);
  return (
    providerModel.toLowerCase().includes(comparable) || model.id.toLowerCase().includes(comparable)
  );
}

/**
 * Filter Pi's available Models to the user's `enabledModels` scope. Pi treats an absent/empty
 * scope as "all available Models"; keep that behavior when no pattern resolves.
 */
export function filterPiModelsByScope(
  models: readonly PiNativeModel[],
  patterns: readonly string[] | undefined,
): PiNativeModel[] {
  if (!patterns || patterns.length === 0) return [...models];
  const patternsWithoutThinking = patterns.map((pattern) => {
    const separator = thinkingSuffixSeparator(pattern);
    return separator === -1 ? pattern : pattern.slice(0, separator).trim();
  });
  const matched = models.filter((model) =>
    patternsWithoutThinking.some((pattern) => pattern.length > 0 && matchesPattern(model, pattern)),
  );
  return matched.length > 0 ? matched : [...models];
}
