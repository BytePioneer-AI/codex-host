import type { SessionNotification, ToolCallUpdate } from "@agentclientprotocol/sdk";
import {
  AcpTurnOutput,
  groupReplayTurns,
  type AcpToolProjection,
  type AcpToolState,
} from "@codexhost/adapter-acp";
import type {
  HostEvent,
  HostFileChange,
  HostItem,
  HostItemOutcome,
  HostItemSnapshot,
  HostTurnSnapshot,
} from "@codexhost/harness-adapter";
import {
  hostItemIdSchema,
  hostTurnIdSchema,
  jsonValueSchema,
  nativeTurnRefSchema,
  type HostTurnId,
} from "@codexhost/shared-contracts";

type Update = SessionNotification["update"];

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function text(value: unknown): string | undefined {
  return typeof value === "string" && value.trim() ? value : undefined;
}

/**
 * Native identity of a Turn: its first assistant message ID, else its first tool call ID.
 * Doubao tags streamed and replayed chunks with the history message ID; streamed rewrites add
 * a `/<revision>` suffix that replay never has.
 */
export class DoubaoTurnKey {
  #message: string | undefined;
  #tool: string | undefined;

  observe(update: Update): void {
    if (
      !this.#message &&
      (update.sessionUpdate === "agent_message_chunk" ||
        update.sessionUpdate === "agent_thought_chunk") &&
      text(update.messageId)
    )
      this.#message = `m:${update.messageId!.replace(/\/\d+$/u, "")}`;
    if (
      !this.#tool &&
      (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update")
    )
      this.#tool = `t:${update.toolCallId}`;
  }

  get value(): string | undefined {
    return this.#message ?? this.#tool;
  }
}

export function classifyDoubaoTool(state: AcpToolState): AcpToolProjection {
  const input = record(state.rawInput);
  if (state.kind === "execute") {
    const cwd = text(input?.cwd);
    return {
      type: "commandExecution",
      command: text(input?.command) ?? text(input?.cmd) ?? state.title ?? "Command",
      ...(cwd ? { cwd } : {}),
    };
  }
  // Edits stay tool calls: AcpTurnOutput adds a fileChange for structured ACP diffs, and
  // DoubaoTurnProjection adds one for Doubao's textual unified diffs.
  const args = jsonValueSchema.safeParse(state.rawInput ?? {});
  return {
    type: "toolExecution",
    toolName: state.title ?? state.kind ?? "Tool",
    arguments: args.success ? args.data : {},
  };
}

const HUNK = /^@@ -\d+(?:,\d+)? \+\d+(?:,\d+)? @@/mu;
const DIFF_LIMIT = 100_000;

/** Doubao reports edit diffs as text content of a tool with exactly one location. */
function textualDiffs(state: ToolCallUpdate): HostFileChange[] {
  const paths = state.locations?.map(({ path }) => path) ?? [];
  const content = state.content ?? [];
  if (paths.length !== 1 || content.some((entry) => entry.type === "diff")) return [];
  const path = paths[0]!;
  return content.flatMap((entry) => {
    if (entry.type !== "content" || entry.content.type !== "text") return [];
    const diff = entry.content.text;
    if (!HUNK.test(diff) || diff.length > DIFF_LIMIT) return [];
    const headed = /^--- .*\n\+\+\+ /mu.test(diff) ? diff : `--- ${path}\n+++ ${path}\n${diff}`;
    return [{ path, kind: "update" as const, unifiedDiff: headed }];
  });
}

/** One Turn's Doubao updates projected to Host Items, keeping the completed snapshots. */
export class DoubaoTurnProjection {
  readonly key = new DoubaoTurnKey();
  readonly items: HostItemSnapshot[] = [];
  readonly #output: AcpTurnOutput;
  readonly #tools = new Map<string, ToolCallUpdate>();
  #tool: ToolCallUpdate | undefined;
  #diffs = 0;

  constructor(
    readonly turnId: HostTurnId,
    readonly emit: (event: HostEvent) => void,
  ) {
    this.#output = new AcpTurnOutput({
      turnId,
      classifyTool: classifyDoubaoTool,
      emit: (event) => this.#forward(event),
    });
  }

  update(notification: SessionNotification): void {
    const { update } = notification;
    this.key.observe(update);
    if (update.sessionUpdate === "tool_call" || update.sessionUpdate === "tool_call_update") {
      const previous = this.#tools.get(update.toolCallId);
      const state: ToolCallUpdate = { ...previous, toolCallId: update.toolCallId };
      for (const field of ["kind", "status", "locations", "content"] as const)
        if (update[field] != null) Object.assign(state, { [field]: update[field] });
      this.#tools.set(update.toolCallId, state);
      this.#tool = state;
    }
    try {
      this.#output.update(notification);
    } finally {
      this.#tool = undefined;
    }
  }

  finish(outcome: HostItemOutcome): void {
    this.#output.finish(outcome);
  }

  #record(event: HostEvent): void {
    this.emit(event);
    if (event.type === "item.completed") this.items.push(event.snapshot);
  }

  #forward(event: HostEvent): void {
    this.#record(event);
    const tool = this.#tool;
    if (
      event.type !== "item.completed" ||
      event.snapshot.item.type !== "toolExecution" ||
      event.snapshot.outcome.status !== "succeeded" ||
      tool?.kind !== "edit"
    )
      return;
    const changes = textualDiffs(tool);
    if (!changes.length) return;
    const item: HostItem = {
      type: "fileChange",
      itemId: hostItemIdSchema.parse(`${this.turnId}:doubao-diff:${++this.#diffs}`),
      changes,
      sourceItemIds: [event.snapshot.item.itemId],
    };
    this.#record({ type: "item.started", turnId: this.turnId, item });
    this.#record({
      type: "item.completed",
      turnId: this.turnId,
      snapshot: { item, outcome: { status: "succeeded" } },
    });
  }
}

/** Replayed `session/load` history as read-only Turns. */
export function doubaoReplayTurns(
  sessionId: string,
  notifications: readonly SessionNotification[],
): HostTurnSnapshot[] {
  const groups = groupReplayTurns(notifications, (chunk, previous) => {
    const last = previous.userChunks.at(-1)?.update.messageId;
    return (
      previous.updates.length > 0 ||
      (Boolean(chunk.update.messageId) && Boolean(last) && chunk.update.messageId !== last)
    );
  });
  return groups.map((group, index) => {
    const key = new DoubaoTurnKey();
    for (const { update } of group.updates) key.observe(update);
    const user = group.userChunks.find(({ update }) => text(update.messageId))?.update.messageId;
    // Position is the last resort for history with no native IDs; it may shift if history changes.
    const nativeTurnKey = key.value ?? (user ? `u:${user}` : `p:${index}`);
    const projection = new DoubaoTurnProjection(
      hostTurnIdSchema.parse(`history:${nativeTurnKey}`),
      () => undefined,
    );
    for (const notification of group.updates) projection.update(notification);
    projection.finish({ status: "succeeded" });
    return {
      nativeTurnRef: nativeTurnRefSchema.parse({
        harnessId: "doubao",
        nativeSessionId: sessionId,
        nativeTurnKey,
        formatVersion: 1,
      }),
      input: [
        {
          type: "text" as const,
          text: group.userChunks
            .map(({ update }) => (update.content.type === "text" ? update.content.text : ""))
            .join(""),
        },
      ],
      items: projection.items,
      outcome: {
        status: "unknown" as const,
        reason: "Doubao ACP history does not record each Turn's stop reason",
      },
    };
  });
}
