// SPDX-License-Identifier: LGPL-3.0-only

import type { HostItemSnapshot, HostTurnSnapshot } from "@codexhost/harness-adapter";
import { hostItemIdSchema, nativeTurnRefSchema, type HarnessId } from "@codexhost/shared-contracts";

import {
  asRecord,
  asString,
  extractGrokApproval,
  extractGrokQuestion,
  parseGrokMessagingCard,
  type GrokApprovalDecisionOption,
  type GrokApprovalKind,
  type GrokFormField,
  type GrokPendingApproval,
  type GrokPendingQuestion,
  type GrokQuestionOption,
} from "./transcript-cards.js";

export {
  asRecord,
  asString,
  type GrokApprovalDecisionOption,
  type GrokApprovalKind,
  type GrokFormField,
  type GrokPendingApproval,
  type GrokPendingQuestion,
  type GrokQuestionOption,
};

export interface GrokToolCallSummary {
  readonly id: string;
  readonly name: string;
  readonly status: "running" | "completed" | "failed";
  readonly summary?: string | undefined;
}

export interface ParsedGrokTranscriptEntry {
  readonly entryId: string;
  readonly seq: string;
  readonly updatedSeq: string;
  readonly revision?: string | undefined;
  readonly role: "user" | "assistant" | "tool" | "system";
  readonly kind: string;
  readonly text: string;
  readonly reasoning?: string | undefined;
  readonly createdAtMs: number;
  readonly hasTimestamp: boolean;
  readonly isStreaming: boolean;
  readonly bodyOmitted?: boolean | undefined;
  readonly clientNonce?: string | undefined;
  readonly requestId?: string | undefined;
  readonly toolCall?: GrokToolCallSummary | undefined;
  readonly approval?: GrokPendingApproval | undefined;
  readonly settledApprovalKey?: string | undefined;
  readonly question?: GrokPendingQuestion | undefined;
}

export function grokSeq(value: unknown): bigint {
  try {
    return BigInt(asString(value) || "0");
  } catch {
    return 0n;
  }
}

export function maxSeqString(left: string, right: string): string {
  return grokSeq(left) >= grokSeq(right) ? left : right;
}

const bodyDecoder = new TextDecoder();

export function decodeTranscriptBody(raw: Record<string, unknown>): Record<string, unknown> {
  const body = raw["body"];
  if (typeof body === "string" && body.length > 0) {
    try {
      const parsed = asRecord(JSON.parse(bodyDecoder.decode(Buffer.from(body, "base64url"))));
      if (parsed) return { ...parsed, ...raw };
    } catch {
      return raw;
    }
  }
  return raw;
}

function extractEntryText(entry: Record<string, unknown>, isStreaming: boolean): string {
  const msg = asRecord(entry["message"]);
  const widget = asRecord(msg?.["widget"] ?? entry["widget"]);
  const candidates = [
    entry["text"],
    entry["content"],
    entry["message"],
    msg?.["text"],
    msg?.["content"],
    widget?.["prompt"],
    widget?.["title"],
    msg?.["title"],
  ];
  for (const candidate of candidates) {
    if (typeof candidate === "string" && candidate.trim()) {
      return isStreaming ? candidate : candidate.trim();
    }
  }
  return "";
}

export function parseGrokTranscriptEntry(
  raw: Record<string, unknown>,
  agentId: string,
  sessionId?: string,
): ParsedGrokTranscriptEntry | null {
  if (!asRecord(raw)) return null;
  const entry = decodeTranscriptBody(raw);
  const scopedAgent = raw["agentId"] ?? raw["agent_id"] ?? entry["agentId"] ?? entry["agent_id"];
  const scopedSession =
    raw["sessionId"] ?? raw["session_id"] ?? entry["sessionId"] ?? entry["session_id"];
  if (
    agentId &&
    ((scopedAgent !== undefined && scopedAgent !== agentId) ||
      (scopedSession !== undefined && scopedSession !== (sessionId ?? "")))
  ) {
    return null;
  }

  const seq = asString(entry["seq"] ?? "0");
  const updatedSeq = asString(
    raw["updated_seq"] ?? raw["updatedSeq"] ?? entry["updated_seq"] ?? entry["updatedSeq"] ?? seq,
  );
  const kind = asString(
    entry["kind"] ?? entry["entry_kind"] ?? entry["entryKind"] ?? entry["type"],
  ).toLowerCase();
  const entryId = asString(
    raw["entry_id"] ??
      raw["entryId"] ??
      entry["id"] ??
      entry["entry_id"] ??
      entry["entryId"] ??
      entry["message_id"] ??
      entry["messageId"] ??
      (seq !== "0" ? `seq_${seq}` : ""),
  );
  if (!entryId) return null;

  const revision = asString(raw["revision"] ?? raw["version"] ?? entry["revision"]) || undefined;
  const timestamp = Number(
    entry["timestampMs"] ?? entry["timestamp_ms"] ?? entry["sentAtMs"] ?? entry["sent_at_ms"] ?? 0,
  );
  const hasTimestamp = Number.isFinite(timestamp) && timestamp > 0;
  const createdAtMs = hasTimestamp ? timestamp : Date.now();
  const isStreaming =
    (raw["is_streaming"] ??
      raw["isStreaming"] ??
      raw["streaming"] ??
      entry["is_streaming"] ??
      entry["isStreaming"] ??
      entry["streaming"]) === true;
  const clientNonce =
    asString(
      raw["client_nonce"] ??
        raw["clientNonce"] ??
        entry["client_nonce"] ??
        entry["clientNonce"] ??
        asRecord(entry["message"])?.["clientNonce"] ??
        asRecord(entry["message"])?.["client_nonce"],
    ) || undefined;
  const requestId =
    asString(raw["request_id"] ?? raw["requestId"] ?? entry["request_id"] ?? entry["requestId"]) ||
    undefined;

  if (kind === "tool-call" || kind === "event") {
    const evObj = asRecord(entry["event"] ?? entry["toolCall"]) ?? entry;
    const evType = asString(
      evObj["type"] ?? entry["eventType"] ?? entry["toolName"] ?? entry["name"] ?? "tool",
    );
    if (evType === "automation-changed") return null;
    const summary = asString(
      evObj["summary"] ?? evObj["title"] ?? entry["summary"] ?? entry["text"],
    ).trim();
    const statusRaw = asString(evObj["status"] ?? entry["status"]).toLowerCase();
    const status: GrokToolCallSummary["status"] =
      statusRaw === "running" || statusRaw === "in_progress"
        ? "running"
        : statusRaw === "failed" || statusRaw === "error" || statusRaw === "errored"
          ? "failed"
          : "completed";
    return {
      entryId,
      seq,
      updatedSeq,
      revision,
      role: "tool",
      kind,
      text: "",
      createdAtMs,
      hasTimestamp,
      isStreaming: false,
      requestId,
      toolCall: { id: entryId, name: evType, status, summary: summary || undefined },
    };
  }

  if (kind === "feedback") return null;

  const sender = asRecord(entry["sender"]);
  const roleRaw = asString(
    raw["role"] ??
      asRecord(raw["sender"])?.["type"] ??
      entry["role"] ??
      sender?.["role"] ??
      sender?.["type"] ??
      asRecord(entry["message"])?.["role"],
  ).toLowerCase();
  const fromAgent = entry["fromAgent"] ?? entry["from_agent"];
  let role: ParsedGrokTranscriptEntry["role"] = "system";
  if (/(?:^|_)user$/u.test(roleRaw) || kind === "user-attachment") role = "user";
  else if (
    /(?:^|_)(?:assistant|bot|agent)$/u.test(roleRaw) ||
    kind === "send-message" ||
    Boolean(fromAgent)
  ) {
    role = "assistant";
  } else if (kind === "message") {
    role = "user";
  }

  const text = extractEntryText(entry, isStreaming);
  const msg = asRecord(entry["message"]);
  const reasoning = asString(entry["reasoning"] ?? msg?.["reasoning"]).trim() || undefined;
  const approvalInfo = role === "assistant" ? extractGrokApproval(entry, agentId, sessionId) : {};
  let approval = approvalInfo.pending;
  let settledApprovalKey = approvalInfo.settledKey;
  let question =
    role === "assistant" ? extractGrokQuestion(entry, agentId, entryId, sessionId) : undefined;

  const embeddedCard = asRecord(msg?.["card"] ?? entry["card"]);
  if (embeddedCard && role === "assistant") {
    const parsedCard = parseGrokMessagingCard(embeddedCard, agentId, sessionId);
    if (parsedCard.approval) approval = parsedCard.approval;
    if (parsedCard.settledKey) settledApprovalKey = parsedCard.settledKey;
    if (parsedCard.question) question = parsedCard.question;
  }

  return {
    entryId,
    seq,
    updatedSeq,
    revision,
    role,
    kind,
    text,
    reasoning,
    createdAtMs,
    hasTimestamp,
    isStreaming,
    bodyOmitted: Boolean(entry["body_omitted"] ?? entry["bodyOmitted"]),
    clientNonce,
    requestId,
    approval,
    settledApprovalKey,
    question,
  };
}

export function compareGrokEntries(
  left: ParsedGrokTranscriptEntry,
  right: ParsedGrokTranscriptEntry,
): number {
  const diff = grokSeq(left.seq) - grokSeq(right.seq);
  if (diff !== 0n) return diff < 0n ? -1 : 1;
  return left.createdAtMs - right.createdAtMs;
}

export function nextTranscriptPageCursor(
  page: Record<string, unknown>,
  entries: readonly ParsedGrokTranscriptEntry[],
  beforeSeq?: string,
): string | undefined {
  if (page["hasMore"] === false || page["has_more"] === false) return undefined;
  const explicit = grokSeq(page["nextBeforeSeq"] ?? page["next_before_seq"]);
  let oldest = 0n;
  for (const entry of entries) {
    const seq = grokSeq(entry.seq);
    if (seq > 0n && (oldest === 0n || seq < oldest)) oldest = seq;
  }
  const next = explicit > 0n ? explicit : oldest;
  return next > 1n && (!beforeSeq || next < grokSeq(beforeSeq)) ? next.toString() : undefined;
}

export function parseTranscriptPage(
  page: unknown,
  agentId: string,
  sessionId = "",
): ParsedGrokTranscriptEntry[] {
  const entries = asRecord(page)?.["entries"];
  if (!Array.isArray(entries)) return [];
  const parsed: ParsedGrokTranscriptEntry[] = [];
  for (const item of entries) {
    const rec = asRecord(item);
    if (!rec) continue;
    const entry = parseGrokTranscriptEntry(rec, agentId, sessionId);
    if (entry) parsed.push(entry);
  }
  return parsed.sort(compareGrokEntries);
}

/** Decode sorted Grok Bot transcript entries into stable `HostTurnSnapshot[]`. */
export function decodeTranscriptToTurns(
  entries: readonly ParsedGrokTranscriptEntry[],
  harnessId: HarnessId,
  nativeSessionId: string,
): HostTurnSnapshot[] {
  const sorted = [...entries].sort(compareGrokEntries);
  const turns: HostTurnSnapshot[] = [];

  interface DraftTurn {
    turnKey: string;
    submissionId?: string | undefined;
    inputText: string[];
    items: HostItemSnapshot[];
    startedAtMs?: number | undefined;
    completedAtMs?: number | undefined;
  }

  let current: DraftTurn | null = null;

  const flush = () => {
    if (!current) return;
    turns.push({
      nativeTurnRef: nativeTurnRefSchema.parse({
        harnessId,
        nativeSessionId,
        nativeTurnKey: current.turnKey,
        formatVersion: 1,
      }),
      ...(current.submissionId ? { submissionId: current.submissionId } : {}),
      input: current.inputText.map((text) => ({ type: "text" as const, text })),
      items: current.items,
      outcome: { status: "succeeded" },
      ...(current.startedAtMs !== undefined ? { startedAtMs: current.startedAtMs } : {}),
      ...(current.completedAtMs !== undefined ? { completedAtMs: current.completedAtMs } : {}),
    });
    current = null;
  };

  for (const entry of sorted) {
    if (entry.role === "user") {
      flush();
      current = {
        turnKey: `u:${entry.entryId}`,
        submissionId: entry.clientNonce,
        inputText: entry.text ? [entry.text] : [],
        items: [],
        startedAtMs: entry.hasTimestamp ? entry.createdAtMs : undefined,
      };
      continue;
    }

    if (entry.role === "tool" && entry.toolCall) {
      if (!current) {
        current = {
          turnKey: `t:${entry.entryId}`,
          inputText: [],
          items: [],
          startedAtMs: entry.hasTimestamp ? entry.createdAtMs : undefined,
        };
      }
      current.items.push({
        item: {
          type: "toolExecution",
          itemId: hostItemIdSchema.parse(`tool:${entry.entryId}`),
          toolName: entry.toolCall.name,
          namespace: "grok-bot",
          arguments: null,
          ...(entry.toolCall.summary
            ? { output: { content: [{ type: "text", text: entry.toolCall.summary }] } }
            : {}),
        },
        outcome:
          entry.toolCall.status === "failed"
            ? {
                status: "failed",
                error: {
                  code: "nativeFailure",
                  message: entry.toolCall.summary ?? "Cloud tool execution failed",
                  retryable: false,
                },
              }
            : { status: "succeeded" },
      });
      if (entry.hasTimestamp) current.completedAtMs = entry.createdAtMs;
      continue;
    }

    if (entry.role === "assistant") {
      if (!entry.text && !entry.reasoning) continue;
      if (!current) {
        current = {
          turnKey: `a:${entry.entryId}`,
          inputText: [],
          items: [],
          startedAtMs: entry.hasTimestamp ? entry.createdAtMs : undefined,
        };
      }
      if (entry.reasoning) {
        current.items.push({
          item: {
            type: "reasoning",
            itemId: hostItemIdSchema.parse(`reasoning:${entry.entryId}`),
            text: entry.reasoning,
          },
          outcome: { status: "succeeded" },
        });
      }
      if (entry.text) {
        current.items.push({
          item: {
            type: "agentMessage",
            itemId: hostItemIdSchema.parse(`msg:${entry.entryId}`),
            text: entry.text,
          },
          outcome: { status: "succeeded" },
        });
      }
      if (entry.hasTimestamp) current.completedAtMs = entry.createdAtMs;
    }
  }

  flush();
  return turns;
}
