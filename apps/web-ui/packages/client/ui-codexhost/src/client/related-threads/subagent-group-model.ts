import type { RelatedThreadCollabItem, RelatedThreadSummary } from "@codexhost/shared-contracts";
import { relativeTime } from "@deepseek-ai/dsh-client-ui-primitives";

export type SubagentStatusBucketKey =
  "active" | "completed" | "failed" | "interrupted" | "stopped" | "unavailable";

export interface SubagentBucketMember {
  readonly id: string;
  readonly name: string | null;
}

export interface SubagentStatusBucket {
  readonly status: SubagentStatusBucketKey;
  readonly members: readonly SubagentBucketMember[];
}

export interface SubagentExpandedRow {
  readonly key: string;
  readonly kind: "message" | "activity";
  readonly tool: string;
  readonly receiverId: string | null;
  readonly displayName: string | null;
  readonly role: string | null;
  readonly model: string | null;
  readonly statusBucket: SubagentStatusBucketKey;
  readonly operationStatus: string;
  readonly rawStatus: string;
  readonly statusMessage: string | null;
  readonly prompt: string | null;
  readonly inProgress: boolean;
  readonly verified?: RelatedThreadSummary | undefined;
}

export interface SubagentGroupModel {
  readonly avatarIds: readonly string[];
  readonly allReceiverIds: readonly string[];
  readonly hasActive: boolean;
  readonly buckets: readonly SubagentStatusBucket[];
  readonly rows: readonly SubagentExpandedRow[];
}

export interface ToolBlockLike {
  readonly callId?: string;
  readonly args?: unknown;
  readonly argsRaw?: string;
  readonly call?: { readonly argsRaw?: string } | null;
  readonly content?: ReadonlyArray<{ readonly type?: string; readonly text?: string }>;
  readonly result?: { readonly content?: ReadonlyArray<{ readonly text?: string }> };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function tryParseCollabJson(text: string | undefined): RelatedThreadCollabItem | null {
  if (typeof text !== "string" || !text.startsWith("{")) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (isRecord(parsed) && parsed.type === "collabAgentToolCall") {
      return parsed as RelatedThreadCollabItem;
    }
  } catch {
    return null;
  }
  return null;
}

/**
 * Extract a `collabAgentToolCall` payload from either a `ToolCallBlock` (`ToolArgs` view)
 * or a plain-object `ToolBlockLike` passed via `tool.call.toolview`.
 */
export function parseCollabPayload(
  block: ToolBlockLike | undefined | null,
): RelatedThreadCollabItem | null {
  if (!block) return null;
  if (Array.isArray(block.content)) {
    for (const part of block.content) {
      const parsed = tryParseCollabJson(part?.text);
      if (parsed) return parsed;
    }
  }
  const legacyResult = tryParseCollabJson(block.result?.content?.[0]?.text);
  if (legacyResult) return legacyResult;

  if (isRecord(block.args)) {
    const maybeToolArgs = block.args as {
      value?: (key: string) => unknown;
      codexhostCollab?: unknown;
    };
    const fromArgs =
      typeof maybeToolArgs.value === "function"
        ? maybeToolArgs.value("codexhostCollab")
        : maybeToolArgs.codexhostCollab;
    if (isRecord(fromArgs) && fromArgs.type === "collabAgentToolCall") {
      return fromArgs as RelatedThreadCollabItem;
    }
  }

  const rawArgs =
    typeof block.call?.argsRaw === "string"
      ? block.call.argsRaw
      : typeof block.argsRaw === "string"
        ? block.argsRaw
        : undefined;
  if (rawArgs && rawArgs.includes("codexhostCollab")) {
    try {
      const parsed = JSON.parse(rawArgs) as Record<string, unknown>;
      if (
        isRecord(parsed.codexhostCollab) &&
        parsed.codexhostCollab.type === "collabAgentToolCall"
      ) {
        return parsed.codexhostCollab as RelatedThreadCollabItem;
      }
    } catch {
      return null;
    }
  }
  return null;
}

/** True for empty-target `wait` collab calls that should be filtered out of inline groups. */
export function isEmptySubagentWait(collab: RelatedThreadCollabItem): boolean {
  return (
    collab.tool === "wait" &&
    collab.receiverThreadIds.length === 0 &&
    Object.keys(collab.agentsStates).length === 0
  );
}

/** Map raw protocol/adapter statuses onto Codex Desktop's 6 summary buckets. */
export function normalizeSubagentBucket(rawStatus: string | undefined): SubagentStatusBucketKey {
  switch (rawStatus) {
    case "pendingInit":
    case "running":
    case "inProgress":
      return "active";
    case "completed":
    case "idle":
    case "notLoaded":
      return "completed";
    case "failed":
    case "errored":
      return "failed";
    case "interrupted":
      return "interrupted";
    case "shutdown":
    case "stopped":
    case "closed":
      return "stopped";
    case "notFound":
    case "unavailable":
      return "unavailable";
    default:
      return "completed";
  }
}

export function isActiveRelatedStatus(status: string | undefined): boolean {
  return status === "running" || status === "inProgress" || status === "pendingInit";
}

function cleanSingleLine(text: string | null | undefined): string | null {
  if (typeof text !== "string") return null;
  const collapsed = text.replace(/\s+/gu, " ").trim();
  return collapsed.length > 0 ? collapsed : null;
}

export function cleanPreviewText(text: string | null | undefined, maxChars = 60): string | null {
  const cleaned = cleanSingleLine(text);
  if (!cleaned) return null;
  if (cleaned.length <= maxChars) return cleaned;
  return `${cleaned.slice(0, maxChars - 1).trimEnd()}…`;
}

function resolvedAgentName(summary: RelatedThreadSummary | undefined): string | null {
  const nick = summary?.agentNickname?.trim();
  if (nick) return nick;
  const title = summary?.title?.trim();
  if (title) return title;
  return null;
}

function resolvedAgentRole(summary: RelatedThreadSummary | undefined): string | null {
  const role = summary?.agentRole?.trim();
  if (!role || role === "default") return null;
  return role;
}

const BUCKET_ORDER: readonly SubagentStatusBucketKey[] = [
  "active",
  "completed",
  "failed",
  "interrupted",
  "stopped",
  "unavailable",
];

function receiversOf(collab: RelatedThreadCollabItem): readonly string[] {
  const ids: string[] = [];
  const seen = new Set<string>();
  for (const id of collab.receiverThreadIds) {
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  for (const id of Object.keys(collab.agentsStates)) {
    if (id && !seen.has(id)) {
      seen.add(id);
      ids.push(id);
    }
  }
  return ids;
}

/**
 * Aggregate a Turn's `subagent_collab` items into one borderless `subagentGroup` view model:
 * - Filters empty-target `wait` items
 * - Deduplicates up to 3 avatar seeds in appearance order
 * - Computes each subagent's final status bucket across all items + verified catalog summaries
 * - Produces flat single-line expanded rows matching Codex Desktop
 */
export function buildSubagentGroupModel(
  collabs: readonly RelatedThreadCollabItem[],
  resolveChild: (receiverId: string) => RelatedThreadSummary | undefined,
): SubagentGroupModel {
  const valid = collabs.filter((item) => !isEmptySubagentWait(item));
  const receiverOrder: string[] = [];
  const receiverSet = new Set<string>();
  const latestStatusByReceiver = new Map<string, SubagentStatusBucketKey>();
  const rows: SubagentExpandedRow[] = [];
  let anyInProgress = false;

  for (const collab of valid) {
    const itemInProgress = isActiveRelatedStatus(collab.status);
    if (itemInProgress) anyInProgress = true;
    const targets = receiversOf(collab);
    const cleanedPrompt = cleanSingleLine(collab.prompt);

    if (targets.length === 0) {
      const bucket = itemInProgress ? "active" : normalizeSubagentBucket(collab.status);
      rows.push({
        key: `${collab.itemId}:pending`,
        kind: "activity",
        tool: collab.tool,
        receiverId: null,
        displayName: null,
        role: null,
        model: collab.model ?? null,
        statusBucket: bucket,
        operationStatus: collab.status,
        rawStatus: collab.status,
        statusMessage: null,
        prompt: cleanedPrompt,
        inProgress: itemInProgress,
      });
      continue;
    }

    for (const receiverId of targets) {
      if (!receiverSet.has(receiverId)) {
        receiverSet.add(receiverId);
        receiverOrder.push(receiverId);
      }
      const verified = resolveChild(receiverId);
      const agentState = collab.agentsStates[receiverId];
      const effectiveRawStatus =
        agentState?.status ||
        (verified && verified.status !== "unknown" ? verified.status : undefined) ||
        (collab.tool === "closeAgent" && collab.status === "completed" ? "stopped" : collab.status);
      const statusBucket = normalizeSubagentBucket(effectiveRawStatus);
      latestStatusByReceiver.set(receiverId, statusBucket);
      if (statusBucket === "active") anyInProgress = true;

      const isMessageTool =
        collab.tool === "sendInput" ||
        collab.tool === "sendMessage" ||
        collab.tool === "followupTask";

      rows.push({
        key: `${collab.itemId}:${receiverId}`,
        kind: isMessageTool ? "message" : "activity",
        tool: collab.tool,
        receiverId,
        displayName: resolvedAgentName(verified),
        role: resolvedAgentRole(verified),
        model: verified?.model ?? collab.model ?? null,
        statusBucket,
        operationStatus: collab.status,
        rawStatus: effectiveRawStatus,
        statusMessage: cleanSingleLine(agentState?.message),
        prompt: cleanedPrompt,
        inProgress: itemInProgress || (collab.tool === "wait" && statusBucket === "active"),
        verified,
      });
    }
  }

  const bucketMap = new Map<SubagentStatusBucketKey, SubagentBucketMember[]>();
  for (const receiverId of receiverOrder) {
    const verified = resolveChild(receiverId);
    const status = latestStatusByReceiver.get(receiverId) ?? "completed";
    let list = bucketMap.get(status);
    if (!list) {
      list = [];
      bucketMap.set(status, list);
    }
    list.push({ id: receiverId, name: resolvedAgentName(verified) });
  }

  const buckets: SubagentStatusBucket[] = [];
  for (const status of BUCKET_ORDER) {
    const members = bucketMap.get(status);
    if (members && members.length > 0) {
      buckets.push({ status, members });
    }
  }

  return {
    avatarIds: receiverOrder.slice(0, 3),
    allReceiverIds: receiverOrder,
    hasActive: anyInProgress || buckets.some((b) => b.status === "active"),
    buckets,
    rows,
  };
}

export interface SubagentSummaryLabels {
  readonly named: (status: SubagentStatusBucketKey, names: string) => string;
  readonly counted: (status: SubagentStatusBucketKey, count: number) => string;
  readonly pendingActive: string;
  readonly pendingFallback: string;
}

/**
 * Format Codex Desktop's bucketed subagent group headline:
 * - Single bucket with `<= 3` named members: `Intl.ListFormat` conjunction + status suffix
 * - `> 3` members or any unnamed member: count phrase (`4 个子智能体已完成` / `4 agents finished`)
 * - Multiple buckets: joined with locale unit list formatter
 */
export function formatSubagentGroupSummary(
  buckets: readonly SubagentStatusBucket[],
  hasActive: boolean,
  locale: string,
  labels: SubagentSummaryLabels,
): string {
  if (buckets.length === 0) {
    return hasActive ? labels.pendingActive : labels.pendingFallback;
  }
  const safeLocale = locale.startsWith("zh") ? "zh-CN" : /^es(?:-|$)/i.test(locale) ? "es" : "en";
  const conjunction = new Intl.ListFormat(safeLocale, { style: "long", type: "conjunction" });
  const unitJoin = new Intl.ListFormat(safeLocale, { style: "narrow", type: "unit" });

  const parts = buckets.map((bucket) => {
    const allNamed =
      bucket.members.length <= 3 && bucket.members.every((member) => member.name !== null);
    if (allNamed) {
      const names = conjunction.format(bucket.members.map((member) => member.name!));
      return labels.named(bucket.status, names);
    }
    return labels.counted(bucket.status, bucket.members.length);
  });

  return parts.length === 1 ? parts[0]! : unitJoin.format(parts);
}

/** Format compact relative time for right-panel done items (e.g. `1个月前`, `3小时前`, `2d ago`). */
export function formatRelatedRelativeTime(
  timestampMs: number,
  nowMs: number,
  locale: string,
): string {
  const bucket = relativeTime(timestampMs, nowMs);
  const isZh = locale.startsWith("zh");
  if (/^es(?:-|$)/i.test(locale)) {
    if (bucket.unit === "now") return "ahora";
    return new Intl.RelativeTimeFormat("es", { style: "short" }).format(-bucket.n, bucket.unit);
  }
  switch (bucket.unit) {
    case "now":
      return isZh ? "刚刚" : "now";
    case "minutes":
      return isZh ? `${bucket.n}分钟前` : `${bucket.n}m ago`;
    case "hours":
      return isZh ? `${bucket.n}小时前` : `${bucket.n}h ago`;
    case "days":
      return isZh ? `${bucket.n}天前` : `${bucket.n}d ago`;
    case "months":
      return isZh ? `${bucket.n}个月前` : `${bucket.n}mo ago`;
    case "years":
      return isZh ? `${bucket.n}年前` : `${bucket.n}y ago`;
  }
}

/** Format live elapsed time for active right-panel items (e.g. `12s`, `3m 05s`, `1h 02m`). */
export function formatElapsedDuration(startedAtMs: number, nowMs: number): string {
  const totalSec = Math.max(0, Math.floor((nowMs - startedAtMs) / 1000));
  if (totalSec < 60) return `${totalSec}s`;
  const totalMin = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  if (totalMin < 60) return `${totalMin}m ${String(sec).padStart(2, "0")}s`;
  const hours = Math.floor(totalMin / 60);
  const min = totalMin % 60;
  return `${hours}h ${String(min).padStart(2, "0")}m`;
}
