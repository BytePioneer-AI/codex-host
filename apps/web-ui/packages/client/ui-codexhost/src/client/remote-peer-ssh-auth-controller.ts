/** Lightweight FIFO prompt queue bridging Host SSH auth events and the lazy modal. */
import type { RemotePeerSshAuthPromptEvent } from "./ssh-peer-contracts.ts";

export interface SshAuthQueueSnapshot {
  readonly queue: readonly RemotePeerSshAuthPromptEvent[];
}

/** FIFO prompt queue fed by `codexhost/remote-peers/ssh/authPrompt` Host events. */
export class RemotePeerSshAuthController {
  private snapshot: SshAuthQueueSnapshot = { queue: [] };
  private readonly listeners = new Set<() => void>();

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): SshAuthQueueSnapshot => this.snapshot;

  enqueue(prompt: RemotePeerSshAuthPromptEvent): void {
    if (this.snapshot.queue.some((item) => item.promptId === prompt.promptId)) return;
    this.snapshot = { queue: [...this.snapshot.queue, prompt] };
    this.emit();
  }

  dismiss(promptId: string): void {
    const next = this.snapshot.queue.filter((item) => item.promptId !== promptId);
    if (next.length === this.snapshot.queue.length) return;
    this.snapshot = { queue: next };
    this.emit();
  }

  clear(): void {
    if (this.snapshot.queue.length === 0) return;
    this.snapshot = { queue: [] };
    this.emit();
  }

  private emit(): void {
    for (const listener of this.listeners) listener();
  }
}

export interface RemotePeerSshAuthModalFace {
  controller: RemotePeerSshAuthController;
}
