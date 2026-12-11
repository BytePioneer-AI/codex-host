/** Public plugin face of the pinned official client-hmr Node entry. */
import type { Context } from "@deepseek-ai/cordis";
export const inject: string[];
export function apply(
  ctx: Context,
  config: { pollIntervalMs?: number; watchBundles?: boolean },
): void;
