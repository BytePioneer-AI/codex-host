import type { ThreadTitleSource } from "@codexhost/shared-contracts";

/**
 * Precedence order for external Thread titles:
 * `user` > `native` > `generated` > `prompt-fallback` > unnamed.
 */
const TITLE_SOURCE_RANK: Readonly<Record<ThreadTitleSource, number>> = {
  "prompt-fallback": 1,
  generated: 2,
  native: 3,
  user: 4,
};

export interface TitleSourceCarrier {
  readonly title: string;
  readonly titleSource?: ThreadTitleSource | undefined;
  readonly titleIsPromptFallback?: true | undefined;
}

/**
 * Resolves the effective provenance of a stored Thread title, preserving compatibility with
 * records written before `titleSource` existed.
 */
export function effectiveTitleSource(record: TitleSourceCarrier): ThreadTitleSource | null {
  if (!record.title) return null;
  if (record.titleSource) return record.titleSource;
  if (record.titleIsPromptFallback) return "prompt-fallback";
  return "user";
}

/** Whether an automatic/native title update from `incoming` may replace `record`'s current title. */
export function canOverwriteTitleSource(
  record: TitleSourceCarrier,
  incoming: ThreadTitleSource,
): boolean {
  const current = effectiveTitleSource(record);
  if (current === null) return true;
  return TITLE_SOURCE_RANK[incoming] > TITLE_SOURCE_RANK[current];
}
