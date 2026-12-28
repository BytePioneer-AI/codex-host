export {
  SelectionActions,
  type SelectionActionsLabels,
  type SelectionAnnotationDraft,
  type SelectionExtraAction,
} from "@deepseek-ai/dsh-client-ui-primitives";

/** True only for settled assistant replies; running and interrupted answers are excluded. */
export function isCompletedAnswerHost(host: Element): boolean {
  return host.hasAttribute("data-selection-answer-settled");
}
