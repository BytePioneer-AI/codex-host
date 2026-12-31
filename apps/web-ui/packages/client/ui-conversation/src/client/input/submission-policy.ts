/**
 * Composer submission and paste policy. Owns live busy-Enter and Markdown-paste
 * preferences, and resolves submission gestures into queue/steer delivery modes;
 * Host and Agent keep the actual delivery-window authority.
 */
import { createSnapshotStore, type SnapshotStore } from "@deepseek-ai/dsh-client-store";
import type { ConfigForm } from "@deepseek-ai/dsh-client-ui-settings/client";
import type {
  BusyEnterBehavior,
  ComposerSubmitGesture,
  InputSubmitMode,
} from "../contract/composer-submission.ts";
import {
  BUSY_ENTER_FIELD,
  DEFAULT_BUSY_ENTER_BEHAVIOR,
  DEFAULT_PASTE_MARKDOWN_MODE,
  PASTE_MARKDOWN_FIELD,
  type ConversationSettings,
  type PasteMarkdownMode,
} from "../../submission-settings.ts";

export {
  DEFAULT_BUSY_ENTER_BEHAVIOR,
  DEFAULT_PASTE_MARKDOWN_MODE,
} from "../../submission-settings.ts";

/**
 * Resolve one submission gesture against the busy-Enter preference. Plain
 * Enter and the primary Send button share the `enter` gesture, so the button
 * delivers exactly what Enter would. Direct `steer` is intentionally
 * best-effort: AgentLoop turns a closed-window submission into the next waking
 * Queue item.
 * @param preferred - the live busy-Enter preference.
 * @param running - whether the addressed agent currently reports busy.
 * @param gesture - plain Enter (or the Send button) or the Cmd/Ctrl-accelerated chord.
 * @param steeringAvailable - whether this session transport supports steering.
 * @returns Queue outside steer-capable busy state; otherwise the preferred mode or its opposite.
 */
export function resolveSubmitMode(
  preferred: BusyEnterBehavior,
  running: boolean,
  gesture: ComposerSubmitGesture,
  steeringAvailable: boolean,
): InputSubmitMode {
  if (!running || !steeringAvailable) return "queue";
  if (gesture === "enter") return preferred;
  return preferred === "queue" ? "steer" : "queue";
}

/**
 * Composer preferences shared by the composer bar, editor runtime, and Settings
 * rows, backed by the Host/browser user-settings document when composed.
 */
export class ComposerSubmissionPolicy {
  /** Reactive busy-Enter source for the composer bar and Settings row. */
  readonly busyEnter: SnapshotStore<BusyEnterBehavior> = createSnapshotStore(
    DEFAULT_BUSY_ENTER_BEHAVIOR,
  );
  /** Reactive Markdown-paste source for the editor runtime and Settings row. */
  readonly pasteMarkdownMode: SnapshotStore<PasteMarkdownMode> = createSnapshotStore(
    DEFAULT_PASTE_MARKDOWN_MODE,
  );
  private readonly unsubscribe: (() => void) | undefined;
  private readonly host: ConfigForm<ConversationSettings> | undefined;

  /**
   * @param host Shared configuration form; omitted keeps the browser-local default.
   */
  constructor(host?: ConfigForm<ConversationSettings>) {
    this.host = host;
    if (host !== undefined) {
      this.unsubscribe = host.subscribe(() => {
        this.adopt(host);
      });
      this.adopt(host);
    }
  }

  /** Release the preference subscription. */
  dispose(): void {
    this.unsubscribe?.();
  }

  /**
   * Change the busy-state submission behavior; the live value publishes
   * before the durable write starts.
   * @param behavior - Queue or Steer.
   */
  setBusyEnter(behavior: BusyEnterBehavior): void {
    if (this.busyEnter.getSnapshot() === behavior) return;
    this.busyEnter.set(behavior);
    void this.host?.set(BUSY_ENTER_FIELD, behavior);
  }

  /**
   * Change how pasted Markdown appears in the composer; the live value publishes
   * before the durable write starts.
   * @param mode - Rendered or Plain text.
   */
  setPasteMarkdownMode(mode: PasteMarkdownMode): void {
    if (this.pasteMarkdownMode.getSnapshot() === mode) return;
    this.pasteMarkdownMode.set(mode);
    void this.host?.set(PASTE_MARKDOWN_FIELD, mode);
  }

  /**
   * Adopt the scope's accepted durable preferences without writing them back.
   * @param host - the constructor-narrowed scope driving this adoption.
   */
  private adopt(host: ConfigForm<ConversationSettings>): void {
    const section = host.getSnapshot().value;
    if (section === undefined) return;
    if (section.busyEnter !== undefined && this.busyEnter.getSnapshot() !== section.busyEnter) {
      this.busyEnter.set(section.busyEnter);
    }
    const nextPasteMode = section.pasteMarkdownMode ?? DEFAULT_PASTE_MARKDOWN_MODE;
    if (this.pasteMarkdownMode.getSnapshot() !== nextPasteMode) {
      this.pasteMarkdownMode.set(nextPasteMode);
    }
  }
}
