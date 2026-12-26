import type { HostEvent } from "@codexhost/harness-adapter";

import { normalizeClaudeNativeTitle } from "./claude-transcript.js";

export interface ClaudeNativeTitlePublisherOptions {
  /** Absent when the Adapter was composed without native title reading. */
  readTitle?: ((input: { cwd: string; sessionId: string }) => Promise<string | null>) | undefined;
  cwd: string;
  sessionId: string;
  /** Whether the owning Session still accepts events. */
  isOpen(): boolean;
  emit(event: HostEvent): void;
}

/**
 * Republishes the title Claude Code persisted for one Session through `session.title.changed`,
 * at most once. Claude Code writes `ai-title` into its transcript while the first reply is in
 * flight and a native rename adds `custom-title`; the Session calls `refresh` as a known
 * Session opens and after each successful Turn until the first title arrives. The Host keeps
 * a native title only while the Thread is unnamed or still shows its prompt fallback, so once
 * the first title is out there is nothing further to republish. A missing, blank or unreadable
 * title leaves the Session untitled instead of deriving one.
 */
export class ClaudeNativeTitlePublisher {
  readonly #options: ClaudeNativeTitlePublisherOptions;
  #published = false;
  #reading: Promise<void> | null = null;

  constructor(options: ClaudeNativeTitlePublisherOptions) {
    this.#options = options;
  }

  /** Starts a read unless a title was already published, one is in flight, or the Session closed. */
  refresh(): void {
    const { readTitle, isOpen } = this.#options;
    if (!readTitle || this.#published || this.#reading || !isOpen()) return;
    const work = (async () => {
      let raw: string | null = null;
      try {
        raw = await readTitle({ cwd: this.#options.cwd, sessionId: this.#options.sessionId });
      } catch {
        raw = null;
      }
      const title = normalizeClaudeNativeTitle(raw);
      if (!title || this.#published || !isOpen()) return;
      this.#published = true;
      this.#options.emit({ type: "session.title.changed", title });
    })().finally(() => {
      if (this.#reading === work) this.#reading = null;
    });
    this.#reading = work;
  }
}
