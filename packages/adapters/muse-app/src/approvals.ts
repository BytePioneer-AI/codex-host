// SPDX-License-Identifier: MIT
// Sentinel egress approval parsing and mapping to codexhost HostApprovalInteraction.

import {
  validateHostApprovalResponse,
  type HarnessError,
  type HostApprovalAction,
  type HostApprovalEffect,
  type HostApprovalInteraction,
  type HostApprovalResponse,
} from "@codexhost/harness-adapter";
import {
  hostInteractionIdSchema,
  type HostInteractionId,
  type HostTurnId,
} from "@codexhost/shared-contracts";

import type { MuseNativeGateway } from "./gateway.js";

export type MuseApprovalDecision =
  "allow_once" | "allow_session" | "allow_always" | "deny" | "deny_always";

export interface MuseApprovalOption {
  readonly kind: MuseApprovalDecision;
  readonly label?: string;
  readonly scope?: string;
}

export interface MuseApprovalRecord {
  readonly id: string;
  readonly status: string;
  readonly title: string;
  readonly description?: string;
  readonly host?: string;
  readonly approvalType?: string;
  readonly options: readonly MuseApprovalOption[];
  readonly messageRevision?: number | string;
  readonly expiresAt?: string;
  readonly raw: Record<string, unknown>;
}

export interface MappedMuseApproval {
  readonly approval: MuseApprovalRecord;
  readonly interaction: HostApprovalInteraction;
  readonly actionDecisions: ReadonlyMap<string, MuseApprovalOption>;
}

const TERMINAL_STATUSES = new Set([
  "approved",
  "allowed",
  "denied",
  "rejected",
  "timed_out",
  "expired",
  "cancelled",
  "canceled",
  "resolved",
  "decided",
]);

const KNOWN_DECISIONS = new Set<MuseApprovalDecision>([
  "allow_once",
  "allow_session",
  "allow_always",
  "deny",
  "deny_always",
]);

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function firstStr(...values: unknown[]): string | undefined {
  for (const value of values) {
    if (typeof value === "string" && value.trim().length > 0) return value.trim();
  }
  return undefined;
}

function isTerminal(record: Record<string, unknown>): boolean {
  const status = firstStr(record.status)?.toLowerCase();
  if (status && TERMINAL_STATUSES.has(status)) return true;
  return !status && Boolean(firstStr(record.decision) || record.decided_at_ms);
}

function parseDecisionOptions(record: Record<string, unknown>): MuseApprovalOption[] {
  const list = record.decision_options;
  if (!Array.isArray(list) || list.length === 0) {
    return [{ kind: "allow_once" }, { kind: "allow_always" }, { kind: "deny" }];
  }
  const options: MuseApprovalOption[] = [];
  const seen = new Set<string>();
  for (const entry of list) {
    if (typeof entry === "string") {
      const kind = entry.trim() as MuseApprovalDecision;
      if (KNOWN_DECISIONS.has(kind) && !seen.has(kind)) {
        seen.add(kind);
        options.push({ kind });
      }
      continue;
    }
    const obj = asRecord(entry);
    if (!obj) continue;
    const rawKind = firstStr(obj.kind, obj.decision, obj.value, obj.id) as
      MuseApprovalDecision | undefined;
    if (!rawKind || !KNOWN_DECISIONS.has(rawKind)) continue;
    const labelObj = asRecord(obj.label);
    const scope = firstStr(
      obj.scope,
      obj.always_scope,
      obj.allow_always_scope,
      labelObj?.scope,
      labelObj?.always_scope,
    );
    const label = firstStr(obj.label_text, obj.text, obj.title, labelObj?.text);
    const dedupKey = `${rawKind}:${scope ?? ""}`;
    if (seen.has(dedupKey)) continue;
    seen.add(dedupKey);
    options.push({
      kind: rawKind,
      ...(label ? { label } : {}),
      ...(scope ? { scope } : {}),
    });
  }
  return options.length > 0
    ? options
    : [{ kind: "allow_once" }, { kind: "allow_always" }, { kind: "deny" }];
}

function extractHost(record: Record<string, unknown>): string | undefined {
  const direct = firstStr(record.host, record.destination_domain, record.domain);
  if (direct) return direct;
  const payload = asRecord(record.payload);
  if (!payload) return undefined;
  for (const value of Object.values(payload)) {
    const sub = asRecord(value);
    if (!sub) continue;
    const host = firstStr(sub.host, sub.destination_domain, sub.domain, sub.origin);
    if (host) return host;
    const urlStr = firstStr(sub.url, sub.destination_url, sub.target_url);
    if (urlStr && /^https?:\/\//iu.test(urlStr)) {
      try {
        return new URL(urlStr).hostname || undefined;
      } catch {
        // Ignore malformed URLs.
      }
    }
  }
  return undefined;
}

export function normalizeMuseApproval(raw: unknown): MuseApprovalRecord | null {
  const root = asRecord(raw);
  if (!root) return null;
  const record = asRecord(root.approval) ?? root;
  const id = firstStr(record.approval_id, record.id);
  if (!id || isTerminal(record)) return null;

  const display = asRecord(record.display);
  const question = asRecord(display?.permission_question) ?? asRecord(record.permission_question);
  const host = extractHost(record);
  const approvalType = firstStr(record.approval_type, asRecord(record.payload)?.type);

  const title =
    firstStr(
      question?.text,
      question?.title,
      display?.title,
      record.title,
      display?.action_description,
      record.action_description,
      display?.display_name,
      record.display_name,
    ) ?? (host ? `Allow Meta Muse access to ${host}` : "Meta Muse egress approval");

  const detailParts = [
    firstStr(
      display?.action_description,
      record.action_description,
      display?.purpose_summary,
      record.purpose_summary,
      display?.reason,
      record.reason,
    ),
    host ? `Destination: ${host}` : undefined,
  ].filter((part): part is string => Boolean(part && part !== title));

  const revision = record.message_revision;
  const expiresAtMs =
    typeof record.expires_at_ms === "number" && Number.isFinite(record.expires_at_ms)
      ? record.expires_at_ms
      : undefined;

  return {
    id,
    status: firstStr(record.status)?.toLowerCase() ?? "pending",
    title,
    ...(detailParts.length > 0 ? { description: detailParts.join("\n") } : {}),
    ...(host ? { host } : {}),
    ...(approvalType ? { approvalType } : {}),
    options: parseDecisionOptions(record),
    ...(typeof revision === "number" || typeof revision === "string"
      ? { messageRevision: revision }
      : {}),
    ...(expiresAtMs ? { expiresAt: new Date(expiresAtMs).toISOString() } : {}),
    raw: record,
  };
}

export function extractPendingMuseApprovals(raw: unknown): MuseApprovalRecord[] {
  const seen = new Map<string, MuseApprovalRecord>();
  const visit = (node: unknown, depth = 0): void => {
    if (depth > 4 || node == null) return;
    if (Array.isArray(node)) {
      for (const item of node) {
        const parsed = normalizeMuseApproval(item);
        if (parsed && !seen.has(parsed.id)) seen.set(parsed.id, parsed);
      }
      return;
    }
    const obj = asRecord(node);
    if (!obj) return;
    for (const key of ["pending", "approvals", "items", "pending_approvals", "result", "data"]) {
      if (key in obj) visit(obj[key], depth + 1);
    }
    const direct = normalizeMuseApproval(obj);
    if (direct && !seen.has(direct.id)) seen.set(direct.id, direct);
  };
  visit(raw);
  return [...seen.values()];
}

function decisionEffect(kind: MuseApprovalDecision): HostApprovalEffect {
  switch (kind) {
    case "allow_once":
      return "allowOnce";
    case "allow_session":
      return "allowForSession";
    case "allow_always":
      return "allowAlways";
    case "deny":
    case "deny_always":
      return "deny";
  }
}

function defaultDecisionLabel(kind: MuseApprovalDecision): string {
  switch (kind) {
    case "allow_once":
      return "Allow once";
    case "allow_session":
      return "Allow for session";
    case "allow_always":
      return "Allow always";
    case "deny":
      return "Deny";
    case "deny_always":
      return "Deny always";
  }
}

export function mapApprovalToHostInteraction(
  approval: MuseApprovalRecord,
  turnId: HostTurnId,
): MappedMuseApproval {
  const interactionId: HostInteractionId = hostInteractionIdSchema.parse(
    `muse-approval:${approval.id}`,
  );
  const actions: HostApprovalAction[] = [];
  const actionDecisions = new Map<string, MuseApprovalOption>();
  for (const [index, option] of approval.options.entries()) {
    const actionId = option.scope ? `${option.kind}:${index}` : option.kind;
    actions.push({
      id: actionId,
      label: option.label ?? defaultDecisionLabel(option.kind),
      effect: decisionEffect(option.kind),
    });
    actionDecisions.set(actionId, option);
  }
  const interaction: HostApprovalInteraction = {
    type: "approval",
    interactionId,
    turnId,
    title: approval.title,
    ...(approval.description ? { description: approval.description } : {}),
    subject: { type: "nativeAction" },
    actions,
    ...(approval.expiresAt ? { expiresAt: approval.expiresAt } : {}),
  };
  return { approval, interaction, actionDecisions };
}

export function buildMuseApprovalDecideParams(
  approval: MuseApprovalRecord,
  option: MuseApprovalOption,
): Record<string, unknown> {
  const raw = approval.raw;
  const isAllowAlways = option.kind === "allow_always";
  const isDenyAlways = option.kind === "deny_always";
  const resolvedScope =
    option.scope ??
    firstStr(raw.always_scope, raw.allow_always_scope) ??
    (approval.approvalType === "connector" && !approval.host
      ? "connector_all_actions"
      : "destination_domain");

  return {
    approval_id: approval.id,
    decision: option.kind,
    ...(isAllowAlways ? { always_scope: resolvedScope, allow_always_scope: resolvedScope } : {}),
    ...(isDenyAlways ? { always_scope: resolvedScope } : {}),
    reason: null,
    expires_at_ms: null,
    notification_channel: "ui",
    expected_message_revision: approval.messageRevision ?? null,
  };
}

export async function listPendingSentinelApprovals(
  gateway: MuseNativeGateway,
  signal?: AbortSignal,
): Promise<MuseApprovalRecord[]> {
  const raw = await gateway.request("egress.approvals", {}, signal ? { signal } : undefined);
  return extractPendingMuseApprovals(raw);
}

export async function submitSentinelApprovalDecision(
  gateway: MuseNativeGateway,
  mapped: MappedMuseApproval,
  response: HostApprovalResponse,
  signal?: AbortSignal,
): Promise<HarnessError | null> {
  const validationError = validateHostApprovalResponse(mapped.interaction, response);
  if (validationError) return validationError;
  const option = mapped.actionDecisions.get(response.actionId);
  if (!option) {
    return {
      code: "invalidRequest",
      message: "Approval action does not map to a Sentinel decision",
      retryable: false,
    };
  }
  const params = buildMuseApprovalDecideParams(mapped.approval, option);
  await gateway.request("egress.approval.decide", params, signal ? { signal } : undefined);
  return null;
}
