import { useCallback, useMemo } from "react";
import type { ReactNode, RefObject } from "react";
import type {
  DraftAttachmentId,
  InputActions,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import {
  ResponseAnnotationMarks as PrimitiveResponseAnnotationMarks,
  highlightResponseRanges,
  lastSelectionRect,
  type ResponseAnnotationLabels,
  type ResponseAnnotationMarkEntry,
} from "@deepseek-ai/dsh-client-ui-primitives";
import type { ChatViewSlotProps } from "../contract/slots.ts";

export { highlightResponseRanges, lastSelectionRect };

const NO_ENTRIES: readonly ResponseAnnotationMarkEntry[] = [];

export function ResponseAnnotationMarks({
  answer,
  answerKey,
  useInput,
  inputActions,
  labels,
}: {
  answer: RefObject<HTMLDivElement | null>;
  answerKey: string;
  useInput: ChatViewSlotProps["useInput"];
  inputActions?: InputActions | undefined;
  labels: ResponseAnnotationLabels;
}): ReactNode {
  const annotations = useInput((state) => state.responseAnnotations);
  const editDisabled = useInput(
    (state) => state.phase === "adjudicating" || state.phase === "submitting",
  );
  // Narrow subscription so hovering an annotation only re-renders its owning answer.
  const hoveredId = useInput((state) => {
    const id = state.hoveredResponseAnnotationId;
    if (id === undefined) return undefined;
    return state.responseAnnotations?.some(
      (annotation) => annotation.id === id && annotation.anchor?.answerKey === answerKey,
    )
      ? id
      : undefined;
  });
  const attached = useMemo<readonly ResponseAnnotationMarkEntry[]>(() => {
    if (annotations === undefined || annotations.length === 0) return NO_ENTRIES;
    const matched: ResponseAnnotationMarkEntry[] = [];
    for (let i = 0; i < annotations.length; i += 1) {
      const annotation = annotations[i]!;
      if (annotation.anchor?.answerKey !== answerKey) continue;
      matched.push({
        id: annotation.id,
        index: i + 1,
        text: annotation.text,
        ...(annotation.annotation === undefined ? {} : { annotation: annotation.annotation }),
        anchor: annotation.anchor,
      });
    }
    return matched.length === 0 ? NO_ENTRIES : matched;
  }, [annotations, answerKey]);

  const handleHover = useCallback(
    (id: string | null) => {
      inputActions?.hoverResponseAnnotation(id as DraftAttachmentId | null);
    },
    [inputActions],
  );
  const handleUpdate = useMemo(
    () =>
      inputActions === undefined
        ? undefined
        : (id: string, comment: string | undefined) => {
            inputActions.updateResponseAnnotation(id as DraftAttachmentId, comment);
          },
    [inputActions],
  );
  const handleRemove = useMemo(
    () =>
      inputActions === undefined
        ? undefined
        : (id: string) => {
            inputActions.removeResponseAnnotation(id as DraftAttachmentId);
          },
    [inputActions],
  );

  return (
    <PrimitiveResponseAnnotationMarks
      answer={answer}
      annotations={attached}
      hoveredId={hoveredId}
      editDisabled={editDisabled}
      labels={labels}
      onHover={inputActions === undefined ? undefined : handleHover}
      onUpdate={handleUpdate}
      onRemove={handleRemove}
    />
  );
}
