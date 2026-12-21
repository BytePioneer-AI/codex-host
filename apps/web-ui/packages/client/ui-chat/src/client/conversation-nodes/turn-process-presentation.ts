import { isVisibleChatNode } from "../contract/chat-visibility.ts";
import type { ChatNode } from "../contract/chat-nodes.ts";
import type {
  ChatLocationNodeIndex,
  ChatNodeStore,
  ChatTurnProcessPresentation,
} from "../contract/snapshot.ts";
import { TURN_PROCESS_INDEPENDENT_KINDS } from "../contract/turn-process.ts";

function nodeTurn(node: ChatNode | undefined): number | undefined {
  const location = node?.location;
  return location?.kind === "turn" || location?.kind === "step" ? location.turn.turn : undefined;
}

function samePresentation(
  left: ChatTurnProcessPresentation | undefined,
  right: ChatTurnProcessPresentation | undefined,
): boolean {
  return (
    left === right ||
    (left !== undefined &&
      right !== undefined &&
      left.spec === right.spec &&
      left.turn === right.turn &&
      left.turnStarted === right.turnStarted &&
      left.turnClosed === right.turnClosed &&
      left.alwaysOpen === right.alwaysOpen &&
      left.hasExternalProcess === right.hasExternalProcess &&
      left.hasInterleavedInput === right.hasInterleavedInput &&
      left.compactAnswer === right.compactAnswer)
  );
}

// Resume starts a separate Turn without a new prompt. Require its loaded
// start and confirmed reply so a partial page cannot hide interrupted work.
function hasAnsweredContinuation(
  turn: number,
  locations: ChatLocationNodeIndex,
  nodes: ChatNodeStore,
): boolean {
  let answered = false;
  for (const key of locations.getTurn(turn + 1)) {
    const node = nodes.get(key) as ChatNode | undefined;
    if (node?.kind === "user" || node?.kind === "steering" || node?.kind === "turn-trigger")
      return false;
    if (node?.kind !== "turn-process") continue;
    const location = node.location;
    if (location.kind !== "turn" && location.kind !== "step") continue;
    const next = location.turn;
    answered =
      next.start !== undefined &&
      next.status === "closed" &&
      next.end?.data.reason.kind === "completed" &&
      node.data.answerStep !== null &&
      next.end.data.finalAssistantStep === node.data.answerStep;
  }
  return answered;
}

function derivePresentation(
  turn: number,
  locations: ChatLocationNodeIndex,
  nodes: ChatNodeStore,
): ChatTurnProcessPresentation | undefined {
  const keys = locations.getTurn(turn);
  const control = keys
    .map((key) => nodes.get(key) as ChatNode | undefined)
    .find((node): node is ChatNode<"turn-process"> => node?.kind === "turn-process");
  if (control === undefined) return undefined;

  const spec = control.data;
  const location = control.location;
  if (location.kind !== "turn" && location.kind !== "step") return undefined;
  let openingHumanAnchor: number | undefined;
  for (const key of keys) {
    const node = nodes.get(key) as ChatNode | undefined;
    if (
      (node?.kind === "user" || node?.kind === "steering" || node?.kind === "turn-trigger") &&
      (spec.controlAnchorSeq === location.turn.start?.seq || node.anchorSeq < spec.controlAnchorSeq)
    ) {
      openingHumanAnchor = Math.min(openingHumanAnchor ?? node.anchorSeq, node.anchorSeq);
    }
  }
  const answerAnchors = keys.flatMap((key) => {
    const node = nodes.get(key) as ChatNode | undefined;
    return node?.kind === "assistant-step" && spec.answerSteps.includes(node.data.step)
      ? [node.anchorSeq]
      : [];
  });
  const firstAnswerAnchor = Math.min(...answerAnchors);
  const lastAnswerAnchor = Math.max(...answerAnchors);

  let hasExternalProcess = false;
  let hasInterleavedInput = false;
  let compactAnswer = true;
  for (const key of keys) {
    const node = nodes.get(key) as ChatNode | undefined;
    if (node === undefined || !isVisibleChatNode(node) || node.kind === "turn-process") continue;
    if (
      (node.kind === "user" || node.kind === "steering" || node.kind === "turn-trigger") &&
      (openingHumanAnchor === undefined || node.anchorSeq > openingHumanAnchor)
    ) {
      if (
        answerAnchors.length < 2 ||
        node.anchorSeq <= firstAnswerAnchor ||
        node.anchorSeq >= lastAnswerAnchor
      )
        hasInterleavedInput = true;
      if (spec.answerAnchorSeq === null || node.anchorSeq < spec.answerAnchorSeq)
        compactAnswer = false;
    }
    if (TURN_PROCESS_INDEPENDENT_KINDS.has(node.kind) || node.anchorSeq < spec.processStartSeq)
      continue;
    if (node.kind !== "assistant-step" || !spec.answerSteps.includes(node.data.step)) {
      hasExternalProcess = true;
    }
  }
  const turnClosed = location.turn.status === "closed";
  const end = location.turn.end?.data;
  const alwaysOpen =
    !turnClosed ||
    hasInterleavedInput ||
    end?.reason.kind === "error" ||
    (end?.reason.kind === "aborted"
      ? spec.answerStep !== null || !hasAnsweredContinuation(turn, locations, nodes)
      : end?.finalAssistantStep === null);
  return {
    turn,
    spec,
    turnStarted: location.turn.start !== undefined,
    turnClosed,
    alwaysOpen,
    hasExternalProcess,
    hasInterleavedInput,
    compactAnswer,
  };
}

/** Mutable projection of cross-Node process layout facts by Turn. */
export class ChatTurnProcessProjector {
  private presentations = new Map<number, ChatTurnProcessPresentation>();

  /**
   * Read the retained process presentation for a Node's Turn.
   * @param node - Current Chat Node.
   * @returns The Turn's process presentation, when present.
   */
  get(node: ChatNode | undefined): ChatTurnProcessPresentation | undefined {
    const turn = nodeTurn(node);
    return turn === undefined ? undefined : this.presentations.get(turn);
  }

  /**
   * Replace every projected Turn.
   * @param order - visible Chat Node order.
   * @param locations - current Chat Location index.
   * @param nodes - current Chat Node store.
   * @returns Turns whose process presentation changed.
   */
  replace(
    order: readonly string[],
    locations: ChatLocationNodeIndex,
    nodes: ChatNodeStore,
  ): ReadonlySet<number> {
    const turns = new Set<number>();
    for (const key of order) {
      const turn = nodeTurn(nodes.get(key) as ChatNode | undefined);
      if (turn !== undefined) turns.add(turn);
    }
    const changed = new Set<number>();
    for (const turn of new Set([...this.presentations.keys(), ...turns])) {
      if (
        this.set(turn, turns.has(turn) ? derivePresentation(turn, locations, nodes) : undefined)
      ) {
        changed.add(turn);
      }
    }
    return changed;
  }

  /**
   * Recompute selected Turns after incremental Node changes.
   * @param turns - affected Turn numbers.
   * @param locations - current Chat Location index.
   * @param nodes - current Chat Node store.
   * @returns Turns whose process presentation changed.
   */
  update(
    turns: ReadonlySet<number>,
    locations: ChatLocationNodeIndex,
    nodes: ChatNodeStore,
  ): ReadonlySet<number> {
    const changed = new Set<number>();
    for (const turn of turns) {
      const wasClosed = this.presentations.get(turn)?.turnClosed;
      const next = derivePresentation(turn, locations, nodes);
      if (this.set(turn, next)) changed.add(turn);
      // A continuation can settle without changing the preceding Turn.
      // Avoid revisiting that Turn on each update while the reply streams.
      if (!wasClosed && !next?.turnClosed) continue;
      const previous = turn - 1;
      if (turns.has(previous) || this.presentations.get(previous)?.spec.answerStep !== null)
        continue;
      if (this.set(previous, derivePresentation(previous, locations, nodes))) changed.add(previous);
    }
    return changed;
  }

  private set(turn: number, next: ChatTurnProcessPresentation | undefined): boolean {
    const current = this.presentations.get(turn);
    if (samePresentation(current, next)) return false;
    if (next === undefined) this.presentations.delete(turn);
    else this.presentations.set(turn, next);
    return true;
  }
}
