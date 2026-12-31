import type { JsonObject, RoutedHarnessId } from "@codexhost/protocol-core";

import {
  DelegationControlError,
  type DelegationMessage,
  type DelegationMessageTurn,
  type DelegationThreadSnapshot,
  type DelegationThreadStatus,
  type ThreadReadInput,
} from "./delegation-types.js";
import { threadRoleFields } from "./role-threads.js";

export const DEFAULT_DELEGATION_TURN_COUNT = 10;
const MAX_TURN_COUNT = 50;

function isRecord(value: unknown): value is JsonObject {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function stringValue(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 ? value : null;
}

function threadTitle(thread: JsonObject): string | null {
  if (typeof thread.name === "string" && thread.name.trim()) return thread.name;
  if (typeof thread.preview === "string" && thread.preview.trim()) return thread.preview;
  return null;
}

function textFromUserItem(item: JsonObject): string {
  if (!Array.isArray(item.content)) return "";
  return item.content
    .flatMap((part) =>
      isRecord(part) && part.type === "text" && typeof part.text === "string" ? [part.text] : [],
    )
    .join("\n");
}

export function delegationThreadStatus(
  value: unknown,
  useOfficialError: boolean,
): DelegationThreadStatus {
  if (!isRecord(value)) return "completed";
  if (value.type === "active") return "running";
  if (useOfficialError && value.type === "systemError") return "failed";
  return "completed";
}

function turnStatus(value: unknown): DelegationThreadStatus {
  if (value === "inProgress" || value === "running") return "running";
  if (value === "failed") return "failed";
  if (value === "interrupted" || value === "cancelled") return "interrupted";
  return "completed";
}

function agentItems(turn: JsonObject): JsonObject[] {
  return Array.isArray(turn.items)
    ? turn.items.filter(
        (item): item is JsonObject => isRecord(item) && item.type === "agentMessage",
      )
    : [];
}

function isFinalPhase(value: unknown): boolean {
  return value === "final" || value === "final_answer";
}

function isUnmarkedPhase(value: unknown): boolean {
  return value === undefined || value === null;
}

function agentText(item: JsonObject): string | null {
  return typeof item.text === "string" && item.text.trim() ? item.text : null;
}

function isSynchronousTool(item: JsonObject): boolean {
  return item.type !== "agentMessage" && item.type !== "userMessage" && item.type !== "reasoning";
}

/** Include every explicit final and the last unmarked reply of each user-steer segment. */
function messageTurn(
  turn: JsonObject,
  turnNumber: number,
  running: boolean,
): DelegationMessageTurn {
  const status = running ? "running" : turnStatus(turn.status);
  const items = Array.isArray(turn.items) ? turn.items : [];
  const selectedReplies = new Set<number>();
  let candidate: number | null = null;
  let candidateBlocked = false;
  let segmentHasFinal = false;
  if (status !== "running") {
    for (const [index, item] of items.entries()) {
      if (!isRecord(item)) {
        if (candidate !== null) candidateBlocked = true;
        continue;
      }
      if (item.type === "userMessage") {
        if (!segmentHasFinal && candidate !== null && !candidateBlocked) {
          selectedReplies.add(candidate);
        }
        candidate = null;
        candidateBlocked = false;
        segmentHasFinal = false;
        continue;
      }
      if (item.type === "agentMessage") {
        const text = agentText(item);
        if (isFinalPhase(item.phase)) {
          segmentHasFinal = true;
          if (text !== null && stringValue(item.id)) selectedReplies.add(index);
        } else if (isUnmarkedPhase(item.phase)) {
          if (text !== null) {
            candidate = index;
            candidateBlocked = false;
          }
        } else if (candidate !== null) candidateBlocked = true;
        continue;
      }
      if (isSynchronousTool(item) && candidate !== null) candidateBlocked = true;
    }
    if (!segmentHasFinal && candidate !== null && !candidateBlocked) {
      selectedReplies.add(candidate);
    }
  }
  const messages: DelegationMessage[] = [];
  for (const [index, item] of items.entries()) {
    if (!isRecord(item)) continue;
    if (item.type === "userMessage") {
      const id = stringValue(item.id);
      const text = textFromUserItem(item);
      if (id && text.trim()) messages.push({ id, role: "user", text });
    } else if (item.type === "agentMessage" && selectedReplies.has(index)) {
      const id = stringValue(item.id);
      const text = agentText(item);
      if (id && text !== null) messages.push({ id, role: "agent", phase: "final", text });
    }
  }
  return { turnId: stringValue(turn.id), turnNumber, status, messages };
}

function latestAgentMessages(turn: JsonObject | null) {
  const turnId = turn ? stringValue(turn.id) : null;
  if (!turn || !turnId) return [];
  const agents = agentItems(turn);
  return agents.flatMap((item, index) => {
    const id = stringValue(item.id);
    if (!id || typeof item.text !== "string" || !item.text.trim()) return [];
    const phase = isFinalPhase(item.phase)
      ? "final"
      : item.phase === "commentary" || turn.status === "inProgress" || index < agents.length - 1
        ? "commentary"
        : "final";
    return [{ id, turnId, phase, text: item.text }];
  });
}

export function validateReadOptions(input: ThreadReadInput): void {
  if (input.view !== "result" && input.view !== "messages") {
    throw new DelegationControlError("INVALID_ARGUMENT", "View must be 'result' or 'messages'");
  }
  if (
    input.watchTurnIds !== undefined &&
    (!Array.isArray(input.watchTurnIds) ||
      input.watchTurnIds.some((id) => typeof id !== "string" || !id))
  )
    throw new DelegationControlError(
      "INVALID_ARGUMENT",
      "watchTurnIds must contain Turn identifiers",
    );
  if (input.view === "result" && (input.from !== undefined || input.to !== undefined)) {
    throw new DelegationControlError("INVALID_ARGUMENT", "--from and --to require --view messages");
  }
  for (const name of ["from", "to"] as const) {
    const value = input[name];
    if (value !== undefined && (!Number.isSafeInteger(value) || value < 1)) {
      throw new DelegationControlError("INVALID_ARGUMENT", `${name} must be a positive integer`);
    }
  }
  if (input.from !== undefined && input.to !== undefined && input.from > input.to) {
    throw new DelegationControlError("INVALID_ARGUMENT", "from must not exceed to");
  }
}

export function resolveDelegationTurnRange(
  totalTurns: number,
  options: Pick<ThreadReadInput, "from" | "to">,
) {
  const to = Math.min(options.to ?? totalTurns, totalTurns);
  const from = options.from ?? Math.max(1, to - DEFAULT_DELEGATION_TURN_COUNT + 1);
  if (from > to) return { from: null, to: null };
  if (to - from + 1 > MAX_TURN_COUNT) {
    throw new DelegationControlError(
      "INVALID_ARGUMENT",
      `A read may return at most ${MAX_TURN_COUNT} Turns`,
    );
  }
  return { from, to };
}

export function projectDelegationThreadSnapshot(
  input: ThreadReadInput & {
    harnessId: RoutedHarnessId;
    thread: JsonObject;
    turns: readonly (JsonObject | undefined)[];
    running: boolean;
    roleSnapshot?: unknown;
  },
): DelegationThreadSnapshot {
  validateReadOptions(input);
  const latestTurn = input.turns.at(-1) ?? null;
  const latestTurnId = latestTurn ? stringValue(latestTurn.id) : null;
  const latestTurnStatus = latestTurn ? turnStatus(latestTurn.status) : null;
  const status = input.running
    ? "running"
    : latestTurnStatus === "failed" || latestTurnStatus === "interrupted"
      ? latestTurnStatus
      : delegationThreadStatus(input.thread.status, input.harnessId === "codex" && !latestTurn);
  const latestTurnMessages = latestAgentMessages(latestTurn);
  const final = latestTurnMessages.filter((message) => message.phase === "final").at(-1);
  const progress =
    input.view === "result"
      ? latestTurnMessages
          .filter((message) => message.phase !== "final")
          .map(({ id, turnId, text }) => ({ id, turnId, text }))
      : [];
  const result = input.running
    ? ({ availability: "pending" } as const)
    : final && status === "completed"
      ? ({ availability: "available", text: final.text } as const)
      : ({
          availability: "unavailable",
          ...(isRecord(latestTurn?.error) && typeof latestTurn.error.message === "string"
            ? { message: latestTurn.error.message }
            : {}),
        } as const);
  const title = threadTitle(input.thread);
  const role = threadRoleFields(
    input.roleSnapshot !== undefined ? input.roleSnapshot : input.thread.roleSnapshot,
  );
  const snapshot: DelegationThreadSnapshot = {
    threadId: input.threadId,
    harnessId: input.harnessId,
    ...(typeof input.thread.cwd === "string" && input.thread.cwd ? { cwd: input.thread.cwd } : {}),
    ...(title ? { title } : {}),
    ...(role.roleSlug !== undefined ? { roleSlug: role.roleSlug } : {}),
    ...(role.roleName !== undefined ? { roleName: role.roleName } : {}),
    status,
    turn:
      latestTurnId && latestTurnStatus ? { turnId: latestTurnId, status: latestTurnStatus } : null,
    progress,
    result,
  };
  if (input.watchTurnIds?.length) {
    const wanted = new Set(input.watchTurnIds);
    if (latestTurnId) wanted.delete(latestTurnId);
    snapshot.matchedTurns = [];
    for (const turn of input.turns) {
      if (!wanted.size) break;
      if (typeof turn?.id === "string" && wanted.delete(turn.id)) {
        const turnFinal = latestAgentMessages(turn)
          .filter((message) => message.phase === "final")
          .at(-1);
        const turnErrorMessage =
          isRecord(turn.error) && typeof turn.error.message === "string"
            ? turn.error.message
            : undefined;
        snapshot.matchedTurns.push({
          turnId: turn.id,
          status: turnStatus(turn.status),
          ...(turnFinal ? { text: turnFinal.text } : {}),
          ...(turnErrorMessage !== undefined ? { errorMessage: turnErrorMessage } : {}),
        });
      }
    }
  }
  if (input.view === "messages") {
    const totalTurns = input.turns.length;
    const range = resolveDelegationTurnRange(totalTurns, input);
    const turns: DelegationMessageTurn[] = [];
    if (range.from !== null && range.to !== null) {
      for (let number = range.to; number >= range.from; number -= 1) {
        const turn = input.turns[number - 1];
        if (turn) turns.push(messageTurn(turn, number, input.running && number === totalTurns));
      }
    }
    return { ...snapshot, totalTurns, ...range, turns };
  }
  return snapshot;
}
