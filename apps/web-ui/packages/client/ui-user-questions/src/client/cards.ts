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
  /** Monotonic order in which this card was parked; higher is more recent. */
  readonly parkedOrder: () => number;
  /** Monotonic order in which this card was last published; higher is more recent. */
  readonly publishOrder: () => number;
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
  readonly #inlineListeners = new Map<string, Set<() => void>>();
  #parkCounter = 0;
  #publishCounter = 0;
  #disposing = false;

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

  /**
   * Reactive inline-card lookup for one `(sessionId, callId)` tool row.
   * Only returns cards whose `pending.inline` is true so plan reviews and
   * approvals stay exclusively in the bottom composer seat.
   */
  inlineSource(sessionId: SessionId, callId: string): HostObservable<PendingQuestion | undefined> {
    const key = PendingQuestion.keyOf(sessionId, callId);
    return {
      getSnapshot: () => {
        const pending = this.#cards.get(key)?.pending;
        return pending !== undefined && pending.inline ? pending : undefined;
      },
      subscribe: (listener) => {
        let listeners = this.#inlineListeners.get(key);
        if (listeners === undefined) {
          listeners = new Set();
          this.#inlineListeners.set(key, listeners);
        }
        listeners.add(listener);
        return () => {
          listeners.delete(listener);
          if (listeners.size === 0) this.#inlineListeners.delete(key);
        };
      },
    };
  }

  #notifyInline(key: string): void {
    const listeners = this.#inlineListeners.get(key);
    if (listeners === undefined) return;
    for (const listener of [...listeners]) listener();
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

  /**
   * The card this Session selects among the domain's published cards: highest
   * precedence wins, and the most recently published card wins a tie — the same
   * rule ui-session applies when it picks the composer seat.
   */
  #selectedCard(sessionId: SessionId): QuestionCard | undefined {
    let selected: QuestionCard | undefined;
    for (const card of this.values()) {
      if (card.pending.sessionId !== sessionId || !card.isPublished()) continue;
      if (
        selected === undefined ||
        this.precedence(card.pending) > this.precedence(selected.pending) ||
        (this.precedence(card.pending) === this.precedence(selected.pending) &&
          card.publishOrder() > selected.publishOrder())
      ) {
        selected = card;
      }
    }
    return selected;
  }

  /** Bring one switchable live card into the composer seat, parking every live card that outranks it. */
  activate(key: string): boolean {
    const card = this.#cards.get(key);
    if (card === undefined || card.pending.review !== undefined) return false;
    if (!card.isPublished() && !card.isParked()) return false;
    const target = this.precedence(card.pending);
    // Decide every withdrawal and blocker before changing any card state.
    const toPark: QuestionCard[] = [];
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
      toPark.push(other);
    }
    for (const other of toPark) other.park();
    card.reveal();
    return true;
  }

  /**
   * Re-publish the cards a switch parked for one Session so they compete for the
   * composer seat again. Higher precedence is revealed last so it wins the seat;
   * equal precedence is revealed in park order so the most recently parked card wins.
   */
  #restoreParked(sessionId: SessionId): void {
    if (this.#disposing) return;
    const parked = this.values()
      .filter(
        (card) =>
          card.pending.sessionId === sessionId &&
          card.pending.review === undefined &&
          card.isParked(),
      )
      .sort(
        (a, b) =>
          this.precedence(a.pending) - this.precedence(b.pending) ||
          a.parkedOrder() - b.parkedOrder(),
      );
    for (const card of parked) card.reveal();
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
    // Inline cards render on their tool row and never claim the composer seat.
    const usesComposerSeat = !pending.inline;
    let published = usesComposerSeat;
    let parked = false;
    let parkedOrder = 0;
    let publishOrder = usesComposerSeat ? ++this.#publishCounter : 0;
    let unpublish: (() => void) | undefined = usesComposerSeat
      ? this.publish(pending, delegate)
      : undefined;
    const card: QuestionCard = {
      pending,
      isPublished: () => published,
      isParked: () => parked,
      parkedOrder: () => parkedOrder,
      publishOrder: () => publishOrder,
      hide: () => {
        if (!published && !parked) return;
        const wasSelected = this.#selectedCard(pending.sessionId) === card;
        unpublish?.();
        unpublish = undefined;
        published = false;
        parked = false;
        this.#refresh(pending.sessionId);
        if (wasSelected) this.#restoreParked(pending.sessionId);
      },
      park: () => {
        if (!published) return;
        unpublish?.();
        unpublish = undefined;
        published = false;
        parked = true;
        parkedOrder = ++this.#parkCounter;
        this.#refresh(pending.sessionId);
      },
      reveal: () => {
        if (pending.inline) return;
        unpublish?.();
        unpublish = this.publish(pending, delegate);
        published = true;
        parked = false;
        parkedOrder = 0;
        publishOrder = ++this.#publishCounter;
        this.#refresh(pending.sessionId);
      },
      remove: () => {
        /* v8 ignore next -- a card leaves the registry once; no caller holds a card the registry already replaced. */
        if (this.#cards.get(pending.key) !== card) return;
        const wasSelected = this.#selectedCard(pending.sessionId) === card;
        this.#cards.delete(pending.key);
        pending.close();
        unpublish?.();
        unpublish = undefined;
        published = false;
        parked = false;
        this.#refresh(pending.sessionId);
        if (pending.inline) this.#notifyInline(pending.key);
        if (wasSelected) this.#restoreParked(pending.sessionId);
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
    if (pending.inline) this.#notifyInline(pending.key);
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
    if (card === undefined || card.pending.inline) return false;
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
    this.#disposing = true;
    try {
      for (const card of this.values()) {
        card.pending.delegate();
        card.remove();
      }
    } finally {
      this.#disposing = false;
    }
  }
}
