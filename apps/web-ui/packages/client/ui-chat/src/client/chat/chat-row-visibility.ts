/**
 * Pure Turn-process visibility and message-identity helpers shared between
 * virtual row projection and `ChatNodeSeat` / `ChatGroupSeat`.
 */
import type { ChatNode } from "../contract/chat-nodes.ts";
import type { ChatTurnProcessPresentation } from "../contract/snapshot.ts";
import type { TurnProcessViewEntry } from "../contract/store.ts";
import {
  TURN_PROCESS_INDEPENDENT_KINDS,
  isIndependentProcessTool,
} from "../contract/turn-process.ts";

export interface NodeProcessState {
  readonly liveProcess: boolean;
  readonly alwaysOpen: boolean;
  readonly processOpen: boolean;
  readonly processWindowReady: boolean;
  readonly answerResponse: boolean;
  readonly lastAnswerResponse: boolean;
  readonly processMember: boolean;
  readonly ownsDisclosure: boolean;
  readonly foldable: boolean;
  readonly controllerInactive: boolean;
  readonly compactAnswer: boolean;
  readonly processHidden: boolean;
}

/** File diffs and compaction stay visible; ordinary tools fold into work details. */
export function isIndependentProcessToolNode(node: ChatNode | undefined): boolean {
  return node?.kind === "tool-call" && isIndependentProcessTool(node.data.root.name);
}

/** Compute the exact Turn-process folding and visibility state for one Chat node. */
export function computeNodeProcessState(
  node: ChatNode | undefined,
  processPresentation: ChatTurnProcessPresentation | undefined,
  storedEntry: Readonly<TurnProcessViewEntry> | undefined,
  foldCompleted: boolean,
  groupPart?: string | undefined,
  forceOpen = false,
): NodeProcessState {
  const processSpec = processPresentation?.spec;
  const processEntry =
    processSpec !== undefined && storedEntry?.answerStep === (processSpec.answerStep ?? 0)
      ? storedEntry
      : undefined;
  const liveProcess = processPresentation !== undefined && !processPresentation.turnClosed;
  const alwaysOpen = processPresentation?.alwaysOpen === true;
  const processOpen = alwaysOpen || processEntry !== undefined || forceOpen;
  // A loaded end makes a partial historical Turn eligible without its start.
  const processWindowReady =
    processSpec !== undefined &&
    processPresentation !== undefined &&
    foldCompleted &&
    processPresentation.turn === processSpec.turn &&
    (processPresentation.turnStarted || processPresentation.turnClosed);
  const answerResponse =
    node !== undefined &&
    processWindowReady &&
    !liveProcess &&
    groupPart !== "reasoning" &&
    node.kind === "assistant-step" &&
    processSpec.answerSteps.includes(node.data.step);
  const lastAnswerResponse =
    answerResponse && node !== undefined && node.data.step === processSpec.answerStep;
  // Live rows retain their first-token anchor, not their later settlement seq.
  const processMember =
    node !== undefined &&
    processWindowReady &&
    !answerResponse &&
    !TURN_PROCESS_INDEPENDENT_KINDS.has(node.kind) &&
    !isIndependentProcessToolNode(node) &&
    node.anchorSeq >= processSpec.processStartSeq;
  const ownsDisclosure = node?.kind === "turn-process" || lastAnswerResponse;
  const foldable =
    processWindowReady && (liveProcess || processMember || answerResponse || ownsDisclosure);
  const controllerInactive = node?.kind === "turn-process" && foldCompleted && !foldable;
  const compactAnswer =
    lastAnswerResponse && foldable && processPresentation.compactAnswer && !processOpen;
  const processHidden = controllerInactive || (foldable && processMember && !processOpen);
  return {
    liveProcess,
    alwaysOpen,
    processOpen,
    processWindowReady,
    answerResponse,
    lastAnswerResponse,
    processMember,
    ownsDisclosure,
    foldable,
    controllerInactive,
    compactAnswer,
    processHidden,
  };
}

/** Whether a process group is hidden by its enclosing collapsed completed Turn. */
export function computeGroupOuterHidden(
  firstNodeProcess: ChatTurnProcessPresentation | undefined,
  storedEntry: Readonly<TurnProcessViewEntry> | undefined,
  foldCompleted: boolean,
  forceOpen = false,
): boolean {
  if (forceOpen) return false;
  const spec = firstNodeProcess?.spec;
  const alwaysOpen = firstNodeProcess?.alwaysOpen === true;
  return (
    foldCompleted &&
    firstNodeProcess?.turnClosed === true &&
    spec !== undefined &&
    !alwaysOpen &&
    storedEntry?.answerStep !== (spec.answerStep ?? 0)
  );
}

const UI_CARD_MESSAGE_ID_PREFIX = "ui-card:";

/** Resolve the stable external `data-message-id` carried by a user, steering, final assistant, or UI card node. */
export function messageIdOfNode(node: ChatNode | undefined): string | undefined {
  if (node === undefined) return undefined;
  if (node.kind === "user" || node.kind === "steering") return node.id || undefined;
  if (node.kind === "assistant-step") return node.data.finalNode?.messageId || undefined;
  if ((node.kind as string) === "ui-card") {
    const cardId = (node.data as { readonly cardId?: unknown } | undefined)?.cardId;
    if (typeof cardId === "string" && cardId.length > 0) {
      return `${UI_CARD_MESSAGE_ID_PREFIX}${cardId}`;
    }
    return node.id || undefined;
  }
  return undefined;
}
