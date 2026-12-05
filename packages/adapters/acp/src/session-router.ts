import type { SessionNotification } from "@agentclientprotocol/sdk";

type UpdateHandler = (notification: SessionNotification) => void | Promise<void>;

export interface AcpSessionRouterOptions {
  /** Unset during session/new, when the Agent has not returned a session ID yet. */
  sessionId?: string;
  maxReplayNotifications?: number;
  onIdleUpdate?: UpdateHandler;
}

type Route = { mode: "idle" } | { mode: "replay" } | { mode: "active"; update: UpdateHandler };

export class AcpSessionRouter {
  sessionId: string | undefined;
  #route: Route = { mode: "idle" };
  #replay: SessionNotification[] = [];
  #replayOverflow = false;
  readonly #maxReplayNotifications: number;

  constructor(readonly options: AcpSessionRouterOptions = {}) {
    this.sessionId = options.sessionId;
    this.#maxReplayNotifications = options.maxReplayNotifications ?? 100_000;
  }

  get replay(): readonly SessionNotification[] {
    return this.#replay;
  }

  takeReplay(): readonly SessionNotification[] {
    const replay = this.#replay;
    this.#replay = [];
    this.#replayOverflow = false;
    return replay;
  }

  get replayOverflow(): boolean {
    return this.#replayOverflow;
  }

  startReplay(): void {
    this.#replay = [];
    this.#replayOverflow = false;
    this.#route = { mode: "replay" };
  }

  startTurn(update: UpdateHandler): void {
    this.#route = { mode: "active", update };
  }

  setIdle(): void {
    this.#route = { mode: "idle" };
  }

  update(notification: SessionNotification): void | Promise<void> {
    if (this.sessionId !== undefined && notification.sessionId !== this.sessionId) return;
    switch (this.#route.mode) {
      case "active":
        return this.#route.update(notification);
      case "idle":
        return this.options.onIdleUpdate?.(notification);
      case "replay":
        if (this.#replay.length < this.#maxReplayNotifications) this.#replay.push(notification);
        else this.#replayOverflow = true;
    }
  }
}
