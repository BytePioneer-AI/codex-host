import {
  composerSuggestionSchema,
  type ComposerSuggestion,
  type ComposerSuggestionParams,
} from "@codexhost/shared-contracts";
import type { ExternalThread } from "./external-thread-runtime.js";

/**
 * Composer suggestions that an external Harness generates itself. The Host samples nothing: it
 * tells the Harness whether the page that sent a message shows suggestions, and forwards results.
 */
export class ExternalComposerSuggestions {
  readonly #publish: (suggestion: ComposerSuggestion) => void;
  readonly #consumers = new Map<string, Set<string>>();
  /** Whether the page that last sent a message to each Thread showed suggestions. */
  readonly #choices = new Map<string, boolean>();
  /** Last known state of the pages' switch, for a new Thread that no page can have subscribed to. */
  #switchedOn = false;

  constructor(publish: (suggestion: ComposerSuggestion) => void) {
    this.#publish = publish;
  }

  /** Takes subscriptions to native Codex Threads as well: they show that the switch is on. */
  update(input: ComposerSuggestionParams): void {
    if (input.action === "subscribe") {
      const consumers = this.#consumers.get(input.threadId) ?? new Set();
      this.#consumers.set(input.threadId, consumers.add(input.consumerId));
      this.#switchedOn = true;
      return;
    }
    const threadIds = input.action === "release" ? [...this.#consumers.keys()] : [input.threadId];
    for (const threadId of threadIds) {
      const consumers = this.#consumers.get(threadId);
      if (consumers?.delete(input.consumerId) && consumers.size === 0)
        this.#consumers.delete(threadId);
    }
  }

  /** A page sent a message. It opens a new Thread, and can subscribe, only after the first one. */
  messageSent(threadId: string, newThread: boolean): void {
    this.#choices.set(threadId, this.#consumers.has(threadId) || (newThread && this.#switchedOn));
  }

  /**
   * Option for a Turn that is about to start. A queued Turn reuses the choice made when its
   * message was sent; without a choice the Harness keeps what it runs with.
   */
  startOption(thread: ExternalThread): { composerSuggestions?: boolean } {
    const choice = this.#choices.get(thread.id);
    if (choice === undefined || !thread.session.capabilities.composerSuggestions) return {};
    this.#switchedOn = choice;
    return { composerSuggestions: choice };
  }

  suggested(threadId: string, sourceTurnId: string, text: string): void {
    if (!this.#consumers.has(threadId)) return;
    const suggestion = composerSuggestionSchema.safeParse({ threadId, sourceTurnId, text });
    if (suggestion.success) this.#publish(suggestion.data);
  }
}
