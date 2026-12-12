import { handoffReturnErrorCode } from "@codexhost/shared-contracts/constants";
import type { ChatKey } from "../locale.ts";

export function handbackErrorKey(error: unknown): ChatKey {
  if (typeof error === "object" && error !== null) {
    if ("code" in error && error.code === "session/handback-unavailable")
      return "handback.error.watchUnavailable";
    if ("details" in error) {
      const code = handoffReturnErrorCode(error.details);
      if (code) return `handback.error.${code}`;
    }
  }
  return "handback.error.unknown";
}
