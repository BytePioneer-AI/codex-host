/**
 * Pure presentation helper for Group Chat `system` timeline notices.
 * Localizes host-generated offline / disconnect / hop-limit notices into the active UI locale
 * and resolves internal `remote-peer:<id>` identifiers to human-readable host display names.
 */
import type { GroupMessage, GroupRoom } from "@codexhost/shared-contracts";
import type { WorkspaceSnapshot } from "@deepseek-ai/dsh-api-workspace-controller/client";
import type { TranslateNS } from "@deepseek-ai/dsh-client-ui-slots";
import { remotePeerIdFromHostId, type RemotePeerSummaryLike } from "./derive.ts";

export interface FormattedGroupSystemNotice {
  readonly text: string;
  readonly isError: boolean;
}

const STEER_UNCONFIRMED_RE =
  /^Could not confirm delivery of #(\d+) to (.+)\. Check the member's Turn before resending\.$/u;

const HOP_LIMIT_RE = /^Automatic relay reached the (\d+)-hop limit\. Waiting for human input\.$/u;

const MEMBER_REMOTE_OFFLINE_RE =
  /^(.+?)\s+failed to reply:\s+Remote peer ['"]([^'"]+)['"]\s+is\s+(offline|disconnected)(?:[;.,].*)?$/iu;

const MEMBER_REMOTE_UNAVAILABLE_RE =
  /^(.+?)\s+failed to reply:\s+Remote peer ['"]([^'"]+)['"]\s+(?:is\s+(?:disabled|not configured|not paired on any active Web bridge)|host channel is unavailable)(?:[;.,].*)?$/iu;

const MEMBER_REMOTE_DISCONNECTED_RE =
  /^(.+?)\s+failed to reply:\s+Remote peer disconnected while waiting for reply\.?$/iu;

const REMOTE_PEER_HOST_TOKEN_RE = /remote-peer:[A-Za-z0-9._-]+/gu;

const GENERIC_ERROR_NOTICE_RE =
  /^(?:Could not deliver|Delivery failed|Failed to deliver|Remote host )|failed to reply\b/iu;

function nonRawDisplayName(candidate: string | undefined): string | undefined {
  const trimmed = candidate?.trim();
  if (!trimmed || trimmed.startsWith("remote-peer:")) return undefined;
  return trimmed;
}

function resolveHostLabel(
  hostRef: string,
  room: GroupRoom,
  workspacesSnapshot?: Pick<WorkspaceSnapshot, "items"> | undefined,
  peersByHostId?: ReadonlyMap<string, RemotePeerSummaryLike> | undefined,
): string {
  const trimmed = hostRef.trim();
  if (!trimmed.startsWith("remote-peer:")) {
    return trimmed;
  }
  const fromPeers = nonRawDisplayName(peersByHostId?.get(trimmed)?.displayName);
  if (fromPeers !== undefined) return fromPeers;

  const activeMemberLabel = room.members
    .filter((m) => m.status !== "removed" && m.hostId === trimmed)
    .map((m) => nonRawDisplayName(m.remote?.displayName))
    .find((label): label is string => label !== undefined);
  if (activeMemberLabel !== undefined) return activeMemberLabel;

  if (room.remote?.hostId === trimmed) {
    const fromRoom = nonRawDisplayName(room.remote.displayName);
    if (fromRoom !== undefined) return fromRoom;
  }

  const fromWorkspace = nonRawDisplayName(
    workspacesSnapshot?.items.find((item) => item.remote?.hostId === trimmed)?.remote?.displayName,
  );
  if (fromWorkspace !== undefined) return fromWorkspace;

  const removedMemberLabel = room.members
    .filter((m) => m.status === "removed" && m.hostId === trimmed)
    .map((m) => nonRawDisplayName(m.remote?.displayName))
    .find((label): label is string => label !== undefined);
  if (removedMemberLabel !== undefined) return removedMemberLabel;

  return remotePeerIdFromHostId(trimmed) ?? trimmed;
}

export function formatGroupSystemNotice(
  rawContent: string,
  room: GroupRoom,
  t: TranslateNS<"codexhostGroups">,
  workspacesSnapshot?: Pick<WorkspaceSnapshot, "items"> | undefined,
  peersByHostId?: ReadonlyMap<string, RemotePeerSummaryLike> | undefined,
): FormattedGroupSystemNotice {
  const trimmed = rawContent.trim();

  const steer = STEER_UNCONFIRMED_RE.exec(trimmed);
  if (steer) {
    return {
      text: t("timeline.steerUnconfirmed", { seq: steer[1]!, name: steer[2]! }),
      isError: true,
    };
  }

  const hopLimitMatch = HOP_LIMIT_RE.exec(trimmed);
  if (hopLimitMatch) {
    return {
      text: t("timeline.hopLimitReached", { hops: hopLimitMatch[1] ?? "" }),
      isError: false,
    };
  }

  const offlineMatch = MEMBER_REMOTE_OFFLINE_RE.exec(trimmed);
  if (offlineMatch) {
    const name = (offlineMatch[1] ?? "").trim();
    const host = resolveHostLabel(offlineMatch[2] ?? "", room, workspacesSnapshot, peersByHostId);
    return {
      text: t("timeline.memberRemoteOffline", { name, host }),
      isError: true,
    };
  }

  const unavailableMatch = MEMBER_REMOTE_UNAVAILABLE_RE.exec(trimmed);
  if (unavailableMatch) {
    const name = (unavailableMatch[1] ?? "").trim();
    const host = resolveHostLabel(
      unavailableMatch[2] ?? "",
      room,
      workspacesSnapshot,
      peersByHostId,
    );
    return {
      text: t("timeline.memberRemoteUnavailable", { name, host }),
      isError: true,
    };
  }

  const disconnectedMatch = MEMBER_REMOTE_DISCONNECTED_RE.exec(trimmed);
  if (disconnectedMatch) {
    const name = (disconnectedMatch[1] ?? "").trim();
    return {
      text: t("timeline.memberRemoteDisconnectedGeneric", { name }),
      isError: true,
    };
  }

  const sanitized = trimmed.replace(REMOTE_PEER_HOST_TOKEN_RE, (token) =>
    resolveHostLabel(token, room, workspacesSnapshot, peersByHostId),
  );
  return {
    text: sanitized,
    isError: GENERIC_ERROR_NOTICE_RE.test(trimmed),
  };
}

export interface InlineSteerReceipt {
  readonly targetSeq: number;
  readonly text: string;
}

/**
 * Extract an inline-foldable steer delivery receipt from a `#<seq> → ...` system notice.
 * Returns null for ordinary system notices or empty receipt text.
 */
export function extractInlineSteerReceipt(
  msg: Pick<GroupMessage, "senderType" | "replyToSeq" | "content">,
): InlineSteerReceipt | null {
  if (msg.senderType !== "system" || msg.replyToSeq === undefined) return null;
  const prefix = `#${String(msg.replyToSeq)} → `;
  if (!msg.content.startsWith(prefix)) return null;
  const text = msg.content.slice(prefix.length).replaceAll("\u3000", " ").trim();
  if (!text) return null;
  return { targetSeq: msg.replyToSeq, text };
}

/**
 * Collect inline steer delivery receipts keyed by their target message `seq`.
 * Multiple receipts targeting the same message are joined with ` · `.
 */
export function collectInlineSteerReceipts(
  messages: readonly Pick<GroupMessage, "senderType" | "replyToSeq" | "content">[],
): Map<number, string> {
  const map = new Map<number, string>();
  for (const msg of messages) {
    const receipt = extractInlineSteerReceipt(msg);
    if (receipt === null) continue;
    const prev = map.get(receipt.targetSeq);
    map.set(receipt.targetSeq, prev ? `${prev} · ${receipt.text}` : receipt.text);
  }
  return map;
}
