import {
  groupMemberThreadKey,
  isGroupMessageVisibleToMember,
  type GroupMember,
  type GroupMessage,
  type GroupRoom,
} from "@codexhost/shared-contracts";
import { isRoutedToGroupMember } from "./group-context-packer.js";

/** Each pending trigger keeps its own routing authority. Newest first for manual steering. */
export interface Wake {
  roomId: string;
  memberId: string;
  senderMemberId?: string | undefined;
  byCreator?: boolean | undefined;
  epoch: number;
  hop: number;
  relayGeneration: number;
  triggerSeq?: number | undefined;
  /** Coalesced work that must remain queued if only the newest trigger is steered. */
  previous?: Wake;
  /** Selected for independent delivery ahead of the ordinary unread batch. */
  priority?: boolean;
  private?: boolean | undefined;
  scheduleOriginated?: boolean | undefined;
}

export function preferWake(candidate: Wake, existing: Wake): boolean {
  if (existing.hop === 0 && candidate.hop > 0) return false;
  if (existing.hop > 0 && candidate.hop === 0) return true;
  if (candidate.relayGeneration !== existing.relayGeneration) {
    return candidate.relayGeneration > existing.relayGeneration;
  }
  if (candidate.epoch !== existing.epoch) {
    return candidate.epoch > existing.epoch;
  }
  if (candidate.hop !== existing.hop) {
    return candidate.hop < existing.hop;
  }
  return Boolean(candidate.byCreator) || !existing.byCreator;
}

export function* wakeTriggers(head: Wake): Generator<Wake> {
  for (let current: Wake | undefined = head; current; current = current.previous) yield current;
}

function chain(triggers: Wake[]): Wake | undefined {
  let head: Wake | undefined;
  for (const { previous: _previous, ...trigger } of triggers.reverse()) {
    head = head ? { ...trigger, previous: head } : trigger;
  }
  return head;
}

export function mergeWakes(older: Wake, incoming: Wake): Wake {
  if (!incoming.previous && (incoming.triggerSeq ?? -1) > (older.triggerSeq ?? -1)) {
    return { ...incoming, previous: older };
  }
  // A failed start can requeue an older batch after newer triggers arrived.
  const bySeq = new Map(
    [...wakeTriggers(older), ...wakeTriggers(incoming)].map((w) => [w.triggerSeq, w]),
  );
  return chain([...bySeq.values()].sort((a, b) => (b.triggerSeq ?? -1) - (a.triggerSeq ?? -1)))!;
}

/** Only the ordinary, coalesced wake uses human priority. Never mix it into a selected trigger. */
export function deliveryWake(head: Wake): Wake {
  let selected = head;
  let isPrivate = false;
  for (const trigger of wakeTriggers(head)) {
    if (!preferWake(selected, trigger)) selected = trigger;
    isPrivate ||= !!trigger.private;
  }
  const { previous: _previous, ...wake } = selected;
  return isPrivate ? { ...wake, private: true } : wake;
}

export function retainWakes(
  head: Wake,
  keep: (wake: Wake) => boolean,
  generation?: number,
): Wake | undefined {
  const triggers = [...wakeTriggers(head)];
  const retained = triggers.filter(keep);
  if (retained.length === triggers.length && generation === undefined) return head;
  return chain(
    generation === undefined
      ? retained
      : retained.map((wake) => ({ ...wake, relayGeneration: generation })),
  );
}

export function nextWake(wakes: ReadonlyMap<string, Wake>) {
  for (const entry of wakes) if (entry[1].priority) return entry;
  return wakes.entries().next().value;
}

export function wakeMessages(
  room: GroupRoom,
  unread: GroupMessage[],
  member: GroupMember,
  threadId: string,
  pending: Wake,
  wake: Wake,
) {
  if (wake.priority) return { messages: unread.filter((m) => m.seq === wake.triggerSeq) };
  const delivered = new Set(member.steeredSeqs);
  const triggerSeqs = new Set<number>();
  // A refusal whose reservation rollback could not be saved is still explicitly pending.
  for (const trigger of wakeTriggers(pending)) {
    if (trigger.triggerSeq === undefined) continue;
    delivered.delete(trigger.triggerSeq);
    triggerSeqs.add(trigger.triggerSeq);
  }
  const messages = unread.filter(
    (m) =>
      !delivered.has(m.seq) && (triggerSeqs.has(m.seq) || isRoutedToGroupMember(room, member, m)),
  );
  let latestSelfSeq = 0;
  let latestUnreadOtherSeq = 0;
  for (const msg of messages) {
    if (msg.senderType === "system") continue;
    if (!isGroupMessageVisibleToMember(msg, member.memberId)) continue;
    const sameThread =
      msg.senderThreadId !== undefined &&
      groupMemberThreadKey(msg.senderHostId, msg.senderThreadId) === threadId;
    if (sameThread || msg.senderMemberId === member.memberId) {
      if (msg.seq > latestSelfSeq) latestSelfSeq = msg.seq;
    } else if (msg.seq > latestUnreadOtherSeq) {
      latestUnreadOtherSeq = msg.seq;
    }
  }
  const supersededBySelfSeq =
    wake.hop > 0 &&
    wake.triggerSeq !== undefined &&
    latestSelfSeq > 0 &&
    latestUnreadOtherSeq > 0 &&
    latestUnreadOtherSeq < latestSelfSeq
      ? latestSelfSeq
      : undefined;
  return { messages, supersededBySelfSeq };
}

export function recordWakeDelivery(member: GroupMember, wake: Wake, lastSeq: number) {
  if (wake.priority && wake.triggerSeq !== undefined) {
    if (!member.steeredSeqs?.includes(wake.triggerSeq))
      (member.steeredSeqs ??= []).push(wake.triggerSeq);
    return;
  }
  member.lastDeliveredSeq = lastSeq;
  const subsequent = member.steeredSeqs?.filter((seq) => seq > lastSeq);
  if (subsequent?.length) member.steeredSeqs = subsequent;
  else delete member.steeredSeqs;
}
