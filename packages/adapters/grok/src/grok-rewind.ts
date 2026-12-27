import path from "node:path";

import type { HarnessError, HarnessResult, HostThreadSnapshot } from "@codexhost/harness-adapter";
import {
  nativeSessionRefSchema,
  type HarnessId,
  type NativeSessionRef,
} from "@codexhost/shared-contracts";

import type { GrokNativeSessionLocation, GrokTransportEvent } from "./acp-transport.js";
import { isGrokMethodNotFound } from "./grok-fork.js";
import { mapGrokReplay, resolveGrokLastTurnPromptIndex } from "./grok-history.js";
import { grokSameWorkspace } from "./native-storage.js";

export const GROK_REWIND_EXECUTE_METHOD = "_x.ai/rewind/execute";
export const GROK_REWIND_POINTS_METHOD = "_x.ai/rewind/points";
const DEFAULT_REWIND_HISTORY_SETTLE_TIMEOUT_MS = 2_000;
const DEFAULT_REWIND_HISTORY_POLL_INTERVAL_MS = 25;

export interface GrokRewindParams {
  sessionId: string;
  targetPromptIndex: number;
  force: true;
  mode: "conversation_only";
}

export interface GrokRewindResponse {
  success: boolean;
  targetPromptIndex: number;
  mode?: string;
  promptText?: string;
  error?: string | null;
}

export interface GrokRewindInput {
  cwd: string;
  harnessId: HarnessId;
  locateSource(sessionId: string): Promise<GrokNativeSessionLocation | null>;
  readHistory(cwd: string, sessionId: string): Promise<GrokTransportEvent[]>;
  rewindAndLoad(params: GrokRewindParams): Promise<{ sessionId: string }>;
  sourceRef: NativeSessionRef;
  historySettleTimeoutMs?: number;
  historyPollIntervalMs?: number;
}

function error(code: HarnessError["code"], message: string, retryable = false): HarnessError {
  return { code, message, retryable };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function delay(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function matchesTurnKeys(
  snapshot: HostThreadSnapshot,
  expectedKeys: readonly string[],
  sessionId: string,
): boolean {
  if (snapshot.turns.length !== expectedKeys.length) return false;
  return snapshot.turns.every(
    (turn, index) =>
      turn.nativeTurnRef.nativeTurnKey === expectedKeys[index] &&
      turn.nativeTurnRef.nativeSessionId === sessionId,
  );
}

export function buildGrokRewindParams(input: {
  sessionId: string;
  targetPromptIndex: number;
}): GrokRewindParams {
  return {
    sessionId: input.sessionId,
    targetPromptIndex: input.targetPromptIndex,
    force: true,
    mode: "conversation_only",
  };
}

export function parseGrokRewindResponse(value: unknown): GrokRewindResponse | null {
  if (!isRecord(value)) return null;
  const payload =
    typeof value.success !== "boolean" && isRecord(value.result) ? value.result : value;
  if (!isRecord(payload) || typeof payload.success !== "boolean") return null;
  return rewindPayload(payload);
}

function rewindPayload(payload: Record<string, unknown>): GrokRewindResponse | null {
  const targetPromptIndex =
    typeof payload.targetPromptIndex === "number"
      ? payload.targetPromptIndex
      : typeof payload.target_prompt_index === "number"
        ? payload.target_prompt_index
        : null;
  if (targetPromptIndex === null || !Number.isInteger(targetPromptIndex) || targetPromptIndex < 0) {
    return null;
  }
  const promptText =
    typeof payload.promptText === "string"
      ? payload.promptText
      : typeof payload.prompt_text === "string"
        ? payload.prompt_text
        : undefined;
  const rewindError =
    typeof payload.error === "string" ? payload.error : payload.error === null ? null : undefined;
  return {
    success: payload.success === true,
    targetPromptIndex,
    ...(typeof payload.mode === "string" ? { mode: payload.mode } : {}),
    ...(promptText !== undefined ? { promptText } : {}),
    ...(rewindError !== undefined ? { error: rewindError } : {}),
  };
}

async function readSnapshot(
  input: Pick<GrokRewindInput, "cwd" | "harnessId" | "readHistory">,
  sessionId: string,
): Promise<HarnessResult<HostThreadSnapshot>> {
  let history: GrokTransportEvent[];
  try {
    history = await input.readHistory(input.cwd, sessionId);
  } catch {
    return {
      ok: false,
      error: error("nativeFailure", "Grok Native Session history could not be read", true),
    };
  }
  try {
    return { ok: true, value: mapGrokReplay(history, input.harnessId, sessionId, input.cwd) };
  } catch {
    return {
      ok: false,
      error: error("protocolError", "Grok Native Session history is invalid"),
    };
  }
}

export async function rewindGrokLastTurn(
  input: GrokRewindInput,
): Promise<HarnessResult<{ sessionId: string }>> {
  const sourceRef = nativeSessionRefSchema.safeParse(input.sourceRef);
  if (!sourceRef.success || sourceRef.data.harnessId !== input.harnessId) {
    return {
      ok: false,
      error: error("invalidRequest", "Grok last-Turn Rewind identity does not belong to Grok"),
    };
  }

  const located = await input.locateSource(sourceRef.data.nativeSessionId);
  if (!located) {
    return {
      ok: false,
      error: error("sessionNotFound", "Grok Native Session is unavailable"),
    };
  }
  const sourceCwd = path.resolve(located.cwd);
  const targetCwd = path.resolve(input.cwd);
  if (!grokSameWorkspace(sourceCwd, targetCwd)) {
    return {
      ok: false,
      error: error("invalidRequest", "Grok last-Turn Rewind must stay in the source cwd"),
    };
  }

  const source = await readSnapshot({ ...input, cwd: sourceCwd }, sourceRef.data.nativeSessionId);
  if (!source.ok) return source;
  const targetPromptIndex = resolveGrokLastTurnPromptIndex(source.value);
  if (source.value.turns.length === 0 || targetPromptIndex === null) {
    return {
      ok: false,
      error: error("invalidState", "Grok Native Session has no Turn to rewind"),
    };
  }

  let sessionId: string;
  try {
    const rewound = await input.rewindAndLoad(
      buildGrokRewindParams({
        sessionId: sourceRef.data.nativeSessionId,
        targetPromptIndex,
      }),
    );
    if (rewound.sessionId !== sourceRef.data.nativeSessionId) {
      throw new Error("Grok Rewind returned a different Session identity");
    }
    sessionId = rewound.sessionId;
  } catch (caught) {
    if (isGrokMethodNotFound(caught)) {
      return {
        ok: false,
        error: error("unsupported", "Grok ACP does not support Session Rewind"),
      };
    }
    const message = caught instanceof Error ? caught.message : String(caught);
    return {
      ok: false,
      error: error(
        "nativeFailure",
        message.includes("Rewind") ? message : "Grok Native Rewind failed",
        true,
      ),
    };
  }

  const sourceKeys = source.value.turns.map((turn) => turn.nativeTurnRef.nativeTurnKey);
  const expectedKeys = sourceKeys.slice(0, -1);
  const settleTimeoutMs = Math.max(
    0,
    input.historySettleTimeoutMs ?? DEFAULT_REWIND_HISTORY_SETTLE_TIMEOUT_MS,
  );
  const pollIntervalMs = Math.max(
    1,
    input.historyPollIntervalMs ?? DEFAULT_REWIND_HISTORY_POLL_INTERVAL_MS,
  );
  const deadline = Date.now() + settleTimeoutMs;

  let derived = await readSnapshot({ ...input, cwd: targetCwd }, sessionId);
  while (true) {
    if (derived.ok && matchesTurnKeys(derived.value, expectedKeys, sessionId)) {
      return { ok: true, value: { sessionId } };
    }
    // Grok CLI persists rewind_marker / pending_rewind asynchronously after acknowledging
    // _x.ai/rewind/execute; wait while native history is still pre-rewind or mid-write.
    const pendingPersist = !derived.ok || matchesTurnKeys(derived.value, sourceKeys, sessionId);
    const remainingMs = deadline - Date.now();
    if (!pendingPersist || remainingMs <= 0) {
      break;
    }
    await delay(Math.min(pollIntervalMs, remainingMs));
    derived = await readSnapshot({ ...input, cwd: targetCwd }, sessionId);
  }

  if (!derived.ok) return derived;
  return {
    ok: false,
    error: error("protocolError", "Grok Native Rewind history is invalid"),
  };
}
