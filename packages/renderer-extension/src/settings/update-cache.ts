import type { UpdateCheckResult, UpdateReleaseHistoryResult } from "@codexhost/shared-contracts";

export interface RendererUpdatePageCache {
  getCheck(): UpdateCheckResult | null;
  setCheck(result: UpdateCheckResult | null): void;
  getHistory(): UpdateReleaseHistoryResult | null;
  setHistory(result: UpdateReleaseHistoryResult | null): void;
  clear(): void;
}

/**
 * In-memory cache scoped to a settings shell / Web page session so reopening
 * Settings -> Updates renders immediately without skeleton flicker.
 */
export function createRendererUpdatePageCache(): RendererUpdatePageCache {
  let checkResult: UpdateCheckResult | null = null;
  let historyResult: UpdateReleaseHistoryResult | null = null;

  return {
    getCheck() {
      return checkResult;
    },
    setCheck(result) {
      checkResult = result;
    },
    getHistory() {
      return historyResult;
    },
    setHistory(result) {
      historyResult = result;
    },
    clear() {
      checkResult = null;
      historyResult = null;
    },
  };
}
