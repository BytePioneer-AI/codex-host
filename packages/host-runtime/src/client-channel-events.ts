import { randomUUID } from "node:crypto";
import { bumpSectionMutationEpoch } from "./external-thread-sections.js";
import type {
  ClientChannelCursor,
  ClientChannelEvent,
  HarnessId,
} from "@codexhost/shared-contracts";

export type TurnNotificationClassification =
  | { readonly kind: "none" }
  | { readonly kind: "pending" }
  | { readonly kind: "resolved"; readonly roomId: string; readonly silent: boolean };

/** Bounded, process-local invalidation journal. No transcript or independent
 * Session ownership is stored here. Slow listeners detach instead of blocking GUI. */
export class ClientChannelEvents {
  readonly epoch = randomUUID();
  private sequence = 0;
  private history: Array<Exclude<ClientChannelEvent, { type: "hello" }>> = [];
  private listeners = new Set<(event: ClientChannelEvent) => void>();
  private turnNotificationClassifier:
    ((threadId: string, turnId: string) => TurnNotificationClassification) | undefined;
  constructor(private readonly capacity = 512) {}
  get cursor(): ClientChannelCursor {
    return { epoch: this.epoch, sequence: this.sequence };
  }
  setTurnNotificationClassifier(
    classifier: ((threadId: string, turnId: string) => TurnNotificationClassification) | undefined,
  ): void {
    this.turnNotificationClassifier = classifier;
  }
  changed(threadId: string, method: string, turnId?: string): void {
    const classification =
      method === "turn/completed" && turnId !== undefined && turnId.length > 0
        ? this.turnNotificationClassifier?.(threadId, turnId)
        : undefined;
    const event: Extract<ClientChannelEvent, { type: "changed" }> = {
      type: "changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
      threadId,
      method,
      ...(classification?.kind === "pending" ? { groupNotificationPending: true } : {}),
      ...(classification?.kind === "resolved" ? { groupNotificationSuppressed: true } : {}),
    };
    this.publish(event);
  }
  groupTurnNotification(input: {
    threadId: string;
    turnId: string;
    roomId?: string;
    silent: boolean;
    failed?: boolean;
  }): void {
    this.publish({
      type: "group-turn-notification",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
      threadId: input.threadId,
      turnId: input.turnId,
      ...(input.roomId !== undefined ? { roomId: input.roomId } : {}),
      silent: input.silent,
      ...(input.failed !== undefined ? { failed: input.failed } : {}),
    });
  }
  projectsChanged(): void {
    this.publish({
      type: "projects-changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
    });
  }
  groupsChanged(roomId?: string): void {
    this.publish({
      type: "groups-changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
      ...(roomId ? { roomId } : {}),
    });
  }
  rolesChanged(): void {
    this.publish({
      type: "roles-changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
    });
  }
  sectionsChanged(): void {
    bumpSectionMutationEpoch();
    this.publish({
      type: "sections-changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
    });
  }
  skillsChanged(cwd?: string): void {
    this.publish({
      type: "skills-changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
      ...(cwd ? { cwd } : {}),
    });
  }
  harnessInspectionChanged(harnessId: string, directoryChanged?: boolean): void {
    this.publish({
      type: "harness-inspection-changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
      harnessId,
      ...(directoryChanged === undefined ? {} : { directoryChanged }),
    });
  }
  harnessAccountsChanged(harnessId?: HarnessId): void {
    this.publish({
      type: "harness-accounts-changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
      ...(harnessId !== undefined ? { harnessId } : {}),
    });
  }
  displaySettingsChanged(): void {
    this.publish({
      type: "display-settings-changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
    });
  }
  preferencesChanged(revision: number): void {
    this.publish({
      type: "preferences-changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
      revision,
    });
  }
  extensionsChanged(revision: number): void {
    this.publish({
      type: "extensions-changed",
      cursor: { epoch: this.epoch, sequence: ++this.sequence },
      revision,
    });
  }
  private publish(event: Exclude<ClientChannelEvent, { type: "hello" }>) {
    this.history.push(event);
    if (this.history.length > this.capacity) this.history.shift();
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        this.listeners.delete(listener);
      }
    }
  }
  subscribe(
    listener: (event: ClientChannelEvent) => void,
    after?: ClientChannelCursor,
  ): () => void {
    const cursor = this.cursor;
    const oldest = this.history[0]?.cursor.sequence ?? cursor.sequence + 1;
    const replay =
      after?.epoch === cursor.epoch &&
      after.sequence >= oldest - 1 &&
      after.sequence <= cursor.sequence;
    listener({ type: "hello", version: 1, cursor, reset: !replay });
    if (replay)
      for (const event of this.history) if (event.cursor.sequence > after.sequence) listener(event);
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  }
  clear(): void {
    this.listeners.clear();
    this.history = [];
  }
}
