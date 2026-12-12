/** Group Chat response-annotation helpers and narrow-subscribed transcript marks. */
import { memo, useCallback, useMemo, useRef, useSyncExternalStore } from "react";
import type { ReactNode, RefObject } from "react";
import {
  parseAnnotatedMessage,
  splitAnnotatedMessage,
  type ParsedAnnotatedMessage,
  type ResponseAnnotation,
} from "@codexhost/shared-contracts/annotations";
import type { GroupMessage } from "@codexhost/shared-contracts";
import {
  ResponseAnnotationMarks,
  type ResponseAnnotationLabels,
  type ResponseAnnotationMarkEntry,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { GroupComposerDraftStore } from "./composer-drafts.ts";

export const EMPTY_GROUP_ANNOTATIONS: readonly ResponseAnnotation[] = Object.freeze([]);
const EMPTY_MARK_ENTRIES: readonly ResponseAnnotationMarkEntry[] = Object.freeze([]);

/** Stable answer-host identity for one settled Group Chat agent message. */
export function groupAnswerKey(seq: number): string {
  return `group-msg:${String(seq)}`;
}

/**
 * Parse a Group Chat user message carrying `<response-annotations>` without
 * truncating ordinary prose that happens to contain `## My request:`.
 */
export function parseGroupAnnotatedContent(content: string): ParsedAnnotatedMessage {
  const split = splitAnnotatedMessage(content);
  if (split.annotations.length > 0) {
    return { annotations: split.annotations, body: split.body };
  }
  const parsed = parseAnnotatedMessage(content);
  if (parsed.annotations.length > 0) {
    return parsed;
  }
  return { annotations: EMPTY_GROUP_ANNOTATIONS, body: content };
}

/**
 * Build a lookup of resolved `:codex-annotation{index="N"}` targets for every
 * settled Agent message in the timeline.
 *
 * Resolution order:
 * 1. The triggering user message referenced by `msg.triggerSeq` when it carries
 *    annotations, or the triggering agent message's resolved annotation context
 *    for agent-to-agent relays.
 * 2. Fallback for messages with `triggerSeq`: the nearest user message with
 *    annotations at or before `msg.triggerSeq` (covers coalesced multi-message
 *    wakes without leaking annotations posted after `triggerSeq`).
 * 3. Fallback for legacy messages without `triggerSeq`: the nearest preceding
 *    user message with annotations.
 */
export function buildAgentReplyAnnotationsMap(
  messages: readonly GroupMessage[],
): ReadonlyMap<number, readonly ResponseAnnotation[]> {
  const userAnnotationsBySeq = new Map<number, readonly ResponseAnnotation[]>();
  const annotatedUserMessages: Array<{
    readonly seq: number;
    readonly annotations: readonly ResponseAnnotation[];
  }> = [];
  const resolvedByAgentSeq = new Map<number, readonly ResponseAnnotation[]>();
  let latestUserAnnotations: readonly ResponseAnnotation[] = EMPTY_GROUP_ANNOTATIONS;

  const latestUserAnnotationsAtOrBefore = (seq: number): readonly ResponseAnnotation[] => {
    for (let i = annotatedUserMessages.length - 1; i >= 0; i -= 1) {
      const entry = annotatedUserMessages[i]!;
      if (entry.seq <= seq) return entry.annotations;
    }
    return EMPTY_GROUP_ANNOTATIONS;
  };

  for (const msg of messages) {
    if (msg.senderType === "user") {
      const { annotations } = parseGroupAnnotatedContent(msg.content);
      if (annotations.length > 0) {
        userAnnotationsBySeq.set(msg.seq, annotations);
        annotatedUserMessages.push({ seq: msg.seq, annotations });
        latestUserAnnotations = annotations;
      }
      continue;
    }
    if (msg.senderType !== "agent") continue;
    const resolved =
      msg.triggerSeq !== undefined
        ? (userAnnotationsBySeq.get(msg.triggerSeq) ??
          resolvedByAgentSeq.get(msg.triggerSeq) ??
          latestUserAnnotationsAtOrBefore(msg.triggerSeq))
        : latestUserAnnotations;
    if (resolved.length > 0) {
      resolvedByAgentSeq.set(msg.seq, resolved);
    }
  }
  return resolvedByAgentSeq;
}

interface NarrowMarkSlice {
  readonly entries: readonly ResponseAnnotationMarkEntry[];
  readonly hoveredId: string | null;
  readonly editDisabled: boolean;
}

const EMPTY_MARK_SLICE: NarrowMarkSlice = Object.freeze({
  entries: EMPTY_MARK_ENTRIES,
  hoveredId: null,
  editDisabled: false,
});

function sameMarkEntries(
  a: readonly ResponseAnnotationMarkEntry[],
  b: readonly ResponseAnnotationMarkEntry[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    const left = a[i]!;
    const right = b[i]!;
    if (
      left.id !== right.id ||
      left.index !== right.index ||
      left.text !== right.text ||
      left.annotation !== right.annotation ||
      left.from !== right.from ||
      left.seq !== right.seq ||
      left.anchor !== right.anchor
    ) {
      return false;
    }
  }
  return true;
}

/**
 * Narrow-subscribed bridge between `GroupComposerDraftStore` and `ui-primitives`
 * `ResponseAnnotationMarks` so hovering/editing one message never re-renders
 * unrelated `GroupTimelineRow` siblings.
 */
export const GroupResponseAnnotationMarks = memo(function GroupResponseAnnotationMarks({
  answer,
  roomId,
  answerKey,
  draftStore,
  labels,
}: {
  readonly answer: RefObject<HTMLDivElement | null>;
  readonly roomId: string;
  readonly answerKey: string;
  readonly draftStore: GroupComposerDraftStore;
  readonly labels: ResponseAnnotationLabels;
}): ReactNode {
  const cachedSliceRef = useRef<NarrowMarkSlice>(EMPTY_MARK_SLICE);

  const subscribe = useCallback(
    (listener: () => void) => draftStore.subscribe(roomId, listener),
    [draftStore, roomId],
  );

  const getSnapshot = useCallback((): NarrowMarkSlice => {
    const snapshot = draftStore.getSnapshot(roomId);
    const matched: ResponseAnnotationMarkEntry[] = [];
    for (let i = 0; i < snapshot.annotations.length; i += 1) {
      const item = snapshot.annotations[i]!;
      if (item.anchor?.answerKey !== answerKey) continue;
      matched.push({
        id: item.id,
        index: i + 1,
        text: item.text,
        ...(item.annotation === undefined ? {} : { annotation: item.annotation }),
        ...(item.from === undefined ? {} : { from: item.from }),
        ...(item.seq === undefined ? {} : { seq: item.seq }),
        anchor: item.anchor,
      });
    }
    const entries = matched.length === 0 ? EMPTY_MARK_ENTRIES : matched;
    const hoveredId =
      snapshot.hoveredAnnotationId !== null &&
      entries.some((entry) => entry.id === snapshot.hoveredAnnotationId)
        ? snapshot.hoveredAnnotationId
        : null;
    const editDisabled = snapshot.sending;
    const prev = cachedSliceRef.current;
    if (
      prev.hoveredId === hoveredId &&
      prev.editDisabled === editDisabled &&
      sameMarkEntries(prev.entries, entries)
    ) {
      return prev;
    }
    const next: NarrowMarkSlice = { entries, hoveredId, editDisabled };
    cachedSliceRef.current = next;
    return next;
  }, [draftStore, roomId, answerKey]);

  const slice = useSyncExternalStore(subscribe, getSnapshot, getSnapshot);

  const handleHover = useCallback(
    (id: string | null) => {
      draftStore.setHoveredAnnotation(roomId, id);
    },
    [draftStore, roomId],
  );
  const handleUpdate = useCallback(
    (id: string, comment: string | undefined) => {
      draftStore.updateAnnotation(roomId, id, comment);
    },
    [draftStore, roomId],
  );
  const handleRemove = useCallback(
    (id: string) => {
      draftStore.removeAnnotation(roomId, id);
    },
    [draftStore, roomId],
  );

  const stableProps = useMemo(
    () => ({
      onHover: handleHover,
      onUpdate: handleUpdate,
      onRemove: handleRemove,
    }),
    [handleHover, handleUpdate, handleRemove],
  );

  return (
    <ResponseAnnotationMarks
      answer={answer}
      annotations={slice.entries}
      hoveredId={slice.hoveredId}
      editDisabled={slice.editDisabled}
      labels={labels}
      onHover={stableProps.onHover}
      onUpdate={stableProps.onUpdate}
      onRemove={stableProps.onRemove}
    />
  );
});
