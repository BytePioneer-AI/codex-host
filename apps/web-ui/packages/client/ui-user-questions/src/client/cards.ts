/**
 * Question card registry: the cards published to the Session pending-interaction
 * registry, the switchable list each Session exposes to the composer, and the
 * seat precedence that decides which card owns the composer slot.
 */
import { brandString } from "@deepseek-ai/dsh-brand";
import type { HostObservable } from "@deepseek-ai/dsh-client-ui-slots";
import type { PendingInteractionPublisher } from "@deepseek-ai/dsh-client-ui-session/client";
import type { UserQuestionRecord } from "@deepseek-ai/dsh-client-ui-tool/client";
import type { ToolCallId } from "@deepseek-ai/dsh-llm";
import type { SessionId } from "@deepseek-ai/dsh-session/types";
import type { AskUserQuestionItem } from "@deepseek-ai/dsh-user-questions/types";
import { PendingQuestion } from "./contract/slots.ts";

/** Composer seat precedence: plan review > generic question > approval. */
export function questionPrecedence(pending: PendingQuestion): number {
  return pending.kind === "approval" ? 0 : pending.kind === "plan-review" ? 2 : 1;
}

/** One card and the composer seat it moves in and out of. */
interface QuestionCard {
  readonly pending: PendingQuestion;
  /** Whether this card is currently published to the composer seat. */
  readonly isPublished: () => boolean;
  /** Withdraw the panel from the composer seat; the request and its countdown stand. */
  readonly hide: () => void;
  /** Withdraw the panel for a switch: the card stays switchable until reopened. */
  readonly park: () => void;
  /** Whether the card is parked by a switch and still switchable. */
  readonly isParked: () => boolean;
  /** Publish the panel last, so it wins the seat against any other pending question. */
  readonly reveal: () => void;
  /** Drop the card for good: the projection no longer lists its call. */
  readonly remove: () => void;
  /** Track forwarded requests through claim opening and waterfall settlement. */
  readonly trackRequest: (completion: Promise<void>) => () => void;
  /** Whether the forwarded request is still opening or waiting for settlement. */
  readonly hasRequest: () => boolean;
}

/** Observable list of switchable pending cards for one Session. */
class QuestionCardList implements HostObservable<readonly PendingQuestion[]> {
  #snapshot: readonly PendingQuestion[] = [];
  readonly #listeners = new Set<() => void>();

  getSnapshot = (): readonly PendingQuestion[] => this.#snapshot;

  subscribe = (listener: () => void): (() => void) => {
    this.#listeners.add(listener);
    return () => {
      this.#listeners.delete(listener);
    };
  };

  set(next: readonly PendingQuestion[]): void {
    if (
      this.#snapshot.length === next.length &&
      this.#snapshot.every((item, index) => item === next[index])
    )
      return;
    this.#snapshot = next;
    for (const listener of [...this.#listeners]) listener();
  }
}

/**
 * Cards published to the Session pending-interaction registry, keyed by
 * `PendingQuestion.key`. A tool-call-keyed card is shared by the forwarded
 * waterfall and the Session projection.
 *
 * A card outlives its seat. Closing the panel only unpublishes it, which keeps
 * the request answerable from its tool call row, so this registry — not the
 * pending-interaction registry — decides when a request is over.
 */
export class QuestionCards {
  readonly #cards = new Map<string, QuestionCard>();
  readonly #lists = new Map<SessionId, QuestionCardList>();

  constructor(
    private readonly publish: PendingInteractionPublisher<PendingQuestion>,
    private readonly precedence: (pending: PendingQuestion) => number = questionPrecedence,
  ) {}

  byCallId(sessionId: SessionId, callId: string): QuestionCard | undefined {
    return this.#cards.get(PendingQuestion.keyOf(sessionId, callId));
  }

  /** Observable state for one card while the registry owns it. */
  source(key: string): PendingQuestion | undefined {
    return this.#cards.get(key)?.pending;
  }

  values(): readonly QuestionCard[] {
    return [...this.#cards.values()];
  }

  /** Keys of every card registered for one Session. */
  keysFor(sessionId: SessionId): readonly string[] {
    return this.values()
      .filter((card) => card.pending.sessionId === sessionId)
      .map((card) => card.pending.key);
  }

  /** Observable list of switchable pending cards for one Session. */
  listFor(sessionId: SessionId): HostObservable<readonly PendingQuestion[]> {
    return this.#list(sessionId);
  }

  #list(sessionId: SessionId): QuestionCardList {
    let list = this.#lists.get(sessionId);
    if (list === undefined) {
      list = new QuestionCardList();
      this.#lists.set(sessionId, list);
    }
    return list;
  }

  #refresh(sessionId: SessionId): void {
    // Every published live card of the Session is switchable, whatever tier it
    // sits in: precedence decides which card owns the composer seat, not which
    // cards the switcher lists. A card parked by a switch stays switchable.
    this.#list(sessionId).set(
      this.values()
        .filter(
          (card) =>
            card.pending.sessionId === sessionId &&
            card.pending.review === undefined &&
            (card.isPublished() || card.isParked()),
        )
        .map((card) => card.pending),
    );
  }

  /** Bring one switchable live card into the composer seat, parking every live card that outranks it. */
  activate(key: string): boolean {
    const card = this.#cards.get(key);
    if (card === undefined || card.pending.review !== undefined) return false;
    if (!card.isPublished() && !card.isParked()) return false;
    const target = this.precedence(card.pending);
    for (const other of this.values()) {
      if (
        other.pending.sessionId !== card.pending.sessionId ||
        other === card ||
        !other.isPublished()
      )
        continue;
      if (this.precedence(other.pending) <= target) continue;
      // A read-only card cannot be withdrawn from the seat, so it blocks switching.
      if (other.pending.review !== undefined) return false;
      other.park();
    }
    card.reveal();
    return true;
  }

  /**
   * Return the card of a tool call, creating and publishing it when absent.
   * A request without a call id always gets a fresh card.
   */
  ensure(
    sessionId: SessionId,
    questions: readonly AskUserQuestionItem[],
    callId: ToolCallId | undefined,
  ): QuestionCard {
    if (callId !== undefined) {
      const existing = this.byCallId(sessionId, callId);
      if (existing !== undefined) return existing;
    }
    return this.#create(
      new PendingQuestion(sessionId, questions, callId, () => this.keysFor(sessionId)),
    );
  }

  /** Publish one carrier into the composer seat and register the card that owns it. */
  #create(pending: PendingQuestion): QuestionCard {
    const requests = new Set<Promise<void>>();
    const delegate = async (): Promise<void> => {
      pending.delegate();
      await Promise.all(requests);
    };
    // Republishing is how a revealed card reaches the seat: the registry keeps
    // the last entry of equal precedence, and it rejects a duplicate key.
    let published = true;
    let parked = false;
    let unpublish: (() => void) | undefined = this.publish(pending, delegate);
    const card: QuestionCard = {
      pending,
      isPublished: () => published,
      isParked: () => parked,
      hide: () => {
        if (!published && !parked) return;
        unpublish?.();
        unpublish = undefined;
        published = false;
        parked = false;
        this.#refresh(pending.sessionId);
      },
      park: () => {
        if (!published) return;
        unpublish?.();
        unpublish = undefined;
        published = false;
        parked = true;
        this.#refresh(pending.sessionId);
      },
      reveal: () => {
        unpublish?.();
        unpublish = this.publish(pending, delegate);
        published = true;
        parked = false;
        this.#refresh(pending.sessionId);
      },
      remove: () => {
        /* v8 ignore next -- a card leaves the registry once; no caller holds a card the registry already replaced. */
        if (this.#cards.get(pending.key) !== card) return;
        this.#cards.delete(pending.key);
        pending.close();
        unpublish?.();
        unpublish = undefined;
        published = false;
        this.#refresh(pending.sessionId);
      },
      trackRequest: (completion) => {
        requests.add(completion);
        return () => {
          requests.delete(completion);
        };
      },
      hasRequest: () => requests.size > 0,
    };
    // A review card has no request left to park: closing it drops the card, and
    // the tool call row builds another one from the same transcript record.
    pending.attachSeat({ hide: pending.review === undefined ? card.hide : card.remove });
    this.#cards.set(pending.key, card);
    this.#refresh(pending.sessionId);
    return card;
  }

  /**
   * Show the panel of one answerable tool call.
   * @param sessionId - Session the tool call belongs to.
   * @param callId - `ask_user_question` call whose panel to show, as its
   * transcript row spells it.
   * @returns whether a card for that call is still answerable.
   */
  reveal(sessionId: SessionId, callId: string): boolean {
    const card = this.byCallId(sessionId, callId);
    if (card === undefined) return false;
    card.reveal();
    return true;
  }

  /**
   * Show one settled tool call's recorded answers as a read-only card. A call
   * that somehow still holds a card is shown as it stands, so a live request is
   * never replaced by a stale copy of itself.
   * @param sessionId - Session the tool call belongs to.
   * @param callId - `ask_user_question` call whose record to show, as its
   * transcript row spells it.
   * @param record - the call's questions and recorded answers.
   * @returns true; a record always produces a card.
   */
  review(sessionId: SessionId, callId: string, record: UserQuestionRecord): boolean {
    const card =
      this.byCallId(sessionId, callId) ??
      this.#create(
        new PendingQuestion(
          sessionId,
          record.questions,
          brandString<ToolCallId>(callId),
          () => this.keysFor(sessionId),
          record.answers,
        ),
      );
    card.reveal();
    return true;
  }

  /**
   * Hand every live waterfall back at plugin teardown. The pending-interaction
   * registry only drains what it currently holds, and a hidden card is not in
   * it, so its Host request would wait for its own abort instead.
   */
  dispose(): void {
    for (const card of this.values()) {
      card.pending.delegate();
      card.remove();
    }
  }
}
