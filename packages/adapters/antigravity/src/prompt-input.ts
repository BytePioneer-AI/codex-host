import { setTimeout as delay } from "node:timers/promises";
import type { TurnStartCommand } from "@codexhost/harness-adapter";
import type { AntigravityPromptInputPart, AntigravityPromptResult } from "./acp-types.js";
import { readSteerInput, steerInputBoundary } from "./native-replay.js";

/** Host text input can carry inline image data URIs without changing the public text contract. */
export function promptParts(
  command: Pick<TurnStartCommand, "input">,
): AntigravityPromptInputPart[] {
  return command.input.flatMap((part): AntigravityPromptInputPart[] => {
    const match = /^data:(image\/[a-zA-Z0-9.+-]+);base64,([a-zA-Z0-9+/=\r\n]+)$/u.exec(
      part.text.trim(),
    );
    return match
      ? [
          {
            type: "image",
            mimeType: match[1] ?? "image/png",
            data: (match[2] ?? "").replace(/\s/gu, ""),
          },
        ]
      : [{ type: "text", text: part.text }];
  });
}

const STEER_RECEIPT_TIMEOUT_MS = 15_000;

// agy may finish the old prompt as soon as another is submitted. Its end_turn and the
// transport write are not receipts for the new input. Wait for the native USER_INPUT commit.
export function prepareSteerReceipt(
  file: string | undefined,
  afterStep: number | undefined,
  expectedInputs: number | undefined,
  parts: readonly AntigravityPromptInputPart[],
): ((prompt: Promise<AntigravityPromptResult>, signal: AbortSignal) => Promise<void>) | undefined {
  const input = parts[0];
  if (
    !file ||
    afterStep === undefined ||
    !expectedInputs ||
    parts.length !== 1 ||
    input?.type !== "text"
  )
    return undefined;
  // Keep this check synchronous with the write so the active prompt cannot change in between.
  const after = steerInputBoundary(file, afterStep, expectedInputs);
  if (after === undefined) return undefined;
  return async (prompt, signal) => {
    // Bound the wait even if the underlying prompt is still running tools.
    const deadline = performance.now() + STEER_RECEIPT_TIMEOUT_MS;
    let failed = false;
    void prompt.catch(() => {
      failed = true;
    });
    for (let wait = 25; !signal.aborted; wait = Math.min(wait * 2, 250)) {
      try {
        const text = readSteerInput(file, after);
        if (text === input.text) return;
        if (text !== undefined) break;
      } catch {
        // A live database may be transiently busy between commits.
      }
      const remaining = deadline - performance.now();
      if (failed || remaining <= 0) break;
      await delay(Math.min(wait, remaining), undefined, { signal }).catch(() => undefined);
    }
    throw new Error("Could not confirm Antigravity steer delivery");
  };
}
