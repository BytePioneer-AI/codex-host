/**
 * Pure presentation helper for Group Chat `system` timeline notices.
 * Localizes host-generated offline / disconnect / hop-limit notices into the active UI locale
 * and resolves internal `remote-peer:<id>` identifiers to human-readable host display names.
 */
import type { GroupMessage, GroupRoom, GroupSteerStatus } from "@codexhost/shared-contracts";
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

export interface GroupSteerReceiptRecord {
  readonly memberId: string;
  readonly status: GroupSteerStatus;
}

export interface InlineSteerReceipt {
  readonly targetSeq: number;
  readonly text: string;
  readonly memberName?: string | undefined;
  readonly status?: GroupSteerStatus | undefined;
  readonly isError?: boolean | undefined;
}

export interface InlineSteerReceiptPart {
  readonly text: string;
  readonly isError: boolean;
}

export interface InlineSteerReceiptSummary {
  readonly parts: readonly InlineSteerReceiptPart[];
  readonly text: string;
  readonly isError: boolean;
}

/**
 * Merge incoming steer receipt statuses for one message `seq`, upgrading earlier statuses
 * for the same member (e.g. `"queued"` -> `"inserted"` after a queue-dock steer).
 */
export function mergeSteerReceiptsForSeq(
  existing: readonly GroupSteerReceiptRecord[] | undefined,
  incoming: readonly GroupSteerReceiptRecord[],
): readonly GroupSteerReceiptRecord[] {
  if (incoming.length === 0) return existing ?? [];
  const next = existing ? [...existing] : [];
  for (const item of incoming) {
    const idx = next.findIndex((entry) => entry.memberId === item.memberId);
    if (idx >= 0) {
      next[idx] = item;
    } else {
      next.push(item);
    }
  }
  return next;
}

function formatSteerReceiptStatus(
  status: GroupSteerStatus,
  name: string,
  t: TranslateNS<"codexhostGroups">,
): string {
  if (status === "inserted") return t("timeline.steerReceiptInserted", { name });
  if (status === "unconfirmed") return t("timeline.steerReceiptUnconfirmed", { name });
  return t("timeline.steerReceiptQueued", { name });
}

/**
 * Extract an inline-foldable steer delivery receipt from either:
 * 1) A host-emitted unconfirmed steer system notice (`Could not confirm delivery of #<seq> to <name>...`), or
 * 2) An explicit `#<seq> → ...` system notice carrying a matching `replyToSeq`.
 * Returns null for ordinary system notices or empty receipt text.
 */
export function extractInlineSteerReceipt(
  msg: Pick<GroupMessage, "senderType" | "replyToSeq" | "content">,
  t?: TranslateNS<"codexhostGroups"> | undefined,
): InlineSteerReceipt | null {
  if (msg.senderType !== "system") return null;
  const trimmed = msg.content.trim();
  const unconfirmed = STEER_UNCONFIRMED_RE.exec(trimmed);
  if (unconfirmed) {
    const targetSeq = Number(unconfirmed[1]);
    const memberName = (unconfirmed[2] ?? "").trim();
    if (Number.isSafeInteger(targetSeq) && targetSeq > 0 && memberName) {
      return {
        targetSeq,
        memberName,
        status: "unconfirmed",
        isError: true,
        text: t
          ? t("timeline.steerReceiptUnconfirmed", { name: memberName })
          : `Steer unconfirmed (${memberName})`,
      };
    }
  }
  if (msg.replyToSeq === undefined) return null;
  const prefix = `#${String(msg.replyToSeq)} → `;
  if (!msg.content.startsWith(prefix)) return null;
  const text = msg.content.slice(prefix.length).replaceAll("\u3000", " ").trim();
  if (!text) return null;
  return { targetSeq: msg.replyToSeq, text };
}

const STEER_STATUS_RANK: Readonly<Record<GroupSteerStatus, number>> = {
  queued: 1,
  inserted: 2,
  unconfirmed: 3,
};

/**
 * Collect inline steer delivery receipts keyed by their target message `seq`, combining:
 * - client-recorded `steerResults` / `steerWake` outcomes (`inserted` / `queued` / `unconfirmed`),
 * - active `room.members[].steeredSeqs` (`inserted`, visible across clients/reloads while running),
 * - foldable system notices (`STEER_UNCONFIRMED_RE` and `#<seq> → ...`).
 *
 * When multiple sources describe the same `(seq, member)`, they merge into a single receipt
 * using priority `unconfirmed > inserted > queued`, so a reload with a retained `steeredSeqs`
 * reservation plus an unconfirmed notice never renders contradictory receipts, and a stale
 * local `queued` receipt upgrades cleanly to `inserted` when another client steers.
 */
export function collectInlineSteerReceipts(input: {
  readonly messages: readonly Pick<GroupMessage, "senderType" | "replyToSeq" | "content">[];
  readonly room: Pick<GroupRoom, "members">;
  readonly recordedReceiptsBySeq?:
    Readonly<Record<number, readonly GroupSteerReceiptRecord[]>> | undefined;
  readonly t: TranslateNS<"codexhostGroups">;
}): Map<number, InlineSteerReceiptSummary> {
  const { messages, room, recordedReceiptsBySeq, t } = input;
  const memberNameById = new Map<string, string>();
  const memberIdByAlias = new Map<string, string | null>();
  const registerAlias = (alias: string, memberId: string): void => {
    const trimmed = alias.trim();
    if (!trimmed) return;
    const existing = memberIdByAlias.get(trimmed);
    if (existing === undefined) {
      memberIdByAlias.set(trimmed, memberId);
    } else if (existing !== memberId) {
      memberIdByAlias.set(trimmed, null);
    }
  };
  for (const member of room.members) {
    const label = member.displayName.trim() || member.handle.trim() || member.memberId;
    memberNameById.set(member.memberId, label);
    registerAlias(label, member.memberId);
    registerAlias(member.displayName, member.memberId);
    registerAlias(member.handle, member.memberId);
    registerAlias(member.memberId, member.memberId);
  }

  const statusBySeqAndMember = new Map<
    number,
    Map<string, { name: string; status: GroupSteerStatus }>
  >();
  const freeformPartsBySeq = new Map<number, InlineSteerReceiptPart[]>();
  const upsertMemberStatus = (
    seq: number,
    memberKey: string,
    name: string,
    status: GroupSteerStatus,
  ): void => {
    let byMember = statusBySeqAndMember.get(seq);
    if (!byMember) {
      byMember = new Map();
      statusBySeqAndMember.set(seq, byMember);
    }
    const existing = byMember.get(memberKey);
    if (!existing) {
      byMember.set(memberKey, { name, status });
      return;
    }
    if (STEER_STATUS_RANK[status] > STEER_STATUS_RANK[existing.status]) {
      existing.status = status;
    }
  };

  if (recordedReceiptsBySeq !== undefined) {
    for (const [rawSeq, entries] of Object.entries(recordedReceiptsBySeq)) {
      const seq = Number(rawSeq);
      if (!Number.isSafeInteger(seq) || seq <= 0) continue;
      for (const entry of entries) {
        const name = memberNameById.get(entry.memberId) ?? entry.memberId;
        upsertMemberStatus(seq, entry.memberId, name, entry.status);
      }
    }
  }

  for (const member of room.members) {
    if (!member.steeredSeqs?.length) continue;
    const name = memberNameById.get(member.memberId) ?? member.memberId;
    for (const seq of member.steeredSeqs) {
      upsertMemberStatus(seq, member.memberId, name, "inserted");
    }
  }

  for (const msg of messages) {
    const receipt = extractInlineSteerReceipt(msg, t);
    if (receipt === null) continue;
    if (receipt.status !== undefined && receipt.memberName !== undefined) {
      const resolvedMemberId = memberIdByAlias.get(receipt.memberName);
      const memberKey =
        typeof resolvedMemberId === "string" ? resolvedMemberId : `name:${receipt.memberName}`;
      const displayName =
        typeof resolvedMemberId === "string"
          ? (memberNameById.get(resolvedMemberId) ?? receipt.memberName)
          : receipt.memberName;
      upsertMemberStatus(receipt.targetSeq, memberKey, displayName, receipt.status);
      continue;
    }
    const list = freeformPartsBySeq.get(receipt.targetSeq);
    const part: InlineSteerReceiptPart = {
      text: receipt.text,
      isError: receipt.isError === true,
    };
    if (list) {
      if (!list.some((item) => item.text === part.text && item.isError === part.isError)) {
        list.push(part);
      }
    } else {
      freeformPartsBySeq.set(receipt.targetSeq, [part]);
    }
  }

  const allSeqs = new Set<number>([...statusBySeqAndMember.keys(), ...freeformPartsBySeq.keys()]);
  const result = new Map<number, InlineSteerReceiptSummary>();
  for (const seq of allSeqs) {
    const parts: InlineSteerReceiptPart[] = [];
    const byMember = statusBySeqAndMember.get(seq);
    if (byMember) {
      for (const { name, status } of byMember.values()) {
        const text = formatSteerReceiptStatus(status, name, t);
        const isError = status === "unconfirmed";
        if (!parts.some((item) => item.text === text && item.isError === isError)) {
          parts.push({ text, isError });
        }
      }
    }
    const freeform = freeformPartsBySeq.get(seq);
    if (freeform) {
      for (const part of freeform) {
        if (!parts.some((item) => item.text === part.text && item.isError === part.isError)) {
          parts.push(part);
        }
      }
    }
    if (parts.length > 0) {
      result.set(seq, {
        parts,
        text: parts.map((item) => item.text).join(" · "),
        isError: parts.some((item) => item.isError),
      });
    }
  }
  return result;
}
