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
  private?: boolean | undefined;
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
