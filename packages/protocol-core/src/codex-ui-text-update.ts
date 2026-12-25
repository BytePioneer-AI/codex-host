import type { HostItem, HostItemUpdate } from "@codexhost/harness-adapter";
import type { LocalMediaMarkdownStream } from "@codexhost/harness-adapter/local-media-markdown";
import type { HostItemId, JsonObject } from "@codexhost/shared-contracts";
import { createAgentMediaStream } from "./codex-agent-media.js";
import { IncrementalReasoningSummary, type ReasoningSummaryOp } from "./reasoning-summary-parts.js";

/** Active text Item state needed to project append and replacement updates. */
export interface ProjectedTextItem {
  media?: LocalMediaMarkdownStream;
  reasoningStream?: IncrementalReasoningSummary;
  wireStarted: boolean;
  /** Authoritative text replaced live wire output; completion replaces the wire Item. */
  wireTextStale?: boolean;
}

export interface TextUpdateWire {
  mediaItem(item: HostItem): HostItem;
  agentMedia(itemId: HostItemId): LocalMediaMarkdownStream;
  flushOpenAgentMedia(beforeItemId: HostItemId, emittedAtMs: number): JsonObject[];
  startWireItem(item: HostItem, startedAtMs: number): JsonObject;
  startReasoningTranscript(
    item: Extract<HostItem, { type: "reasoning" }>,
    startedAtMs: number,
  ): JsonObject;
  reasoningOutputDelta(itemId: HostItemId, delta: string, emittedAtMs: number): JsonObject;
  reasoningSummaryMessages(
    itemId: HostItemId,
    ops: readonly ReasoningSummaryOp[],
    emittedAtMs: number,
  ): JsonObject[];
  agentDelta(itemId: HostItemId, delta: string, emittedAtMs: number): JsonObject;
}

export function applyHostItemUpdate(item: HostItem, update: HostItemUpdate): HostItem {
  if (
    (item.type === "agentMessage" || item.type === "reasoning") &&
    (update.type === "text.append" || update.type === "text.replace")
  ) {
    return {
      ...item,
      text: update.type === "text.append" ? item.text + update.text : update.text,
    };
  }
  if (item.type === "commandExecution" && update.type === "output.append") {
    return { ...item, output: (item.output ?? "") + update.text };
  }
  if (item.type === "toolExecution" && update.type === "output.replace") {
    return { ...item, output: update.output };
  }
  if (item.type === "fileChange" && update.type === "fileChanges.replace") {
    return { ...item, changes: update.changes };
  }
  if (item.type === "subagentDelegation" && update.type === "subagents.replace") {
    return { ...item, subagents: update.subagents };
  }
  throw new Error(`Host Item '${item.type}' cannot apply update '${update.type}'`);
}

/**
 * Projects append and authoritative replacement updates for text Items. Once a
 * replacement overtakes append-only wire output, later text stays internal until
 * completion replaces the wire Item with the authoritative value.
 */
export function projectTextUpdate(input: {
  update: HostItemUpdate;
  itemId: HostItemId;
  previous: HostItem;
  next: HostItem;
  projected: ProjectedTextItem;
  emittedAtMs: number;
  background: boolean;
  cwd: string;
  wire: TextUpdateWire;
}): JsonObject[] | undefined {
  const { update, itemId, previous, next, projected, emittedAtMs, background, cwd, wire } = input;
  if (update.type !== "text.append" && update.type !== "text.replace") return undefined;
  const messages: JsonObject[] = [];
  if (update.type === "text.replace") {
    if (next.type === "agentMessage") {
      const before = projected.wireStarted ? undefined : wire.mediaItem(previous);
      const { media, delta: initial } = createAgentMediaStream(next.text, cwd);
      projected.media = media;
      if (projected.wireStarted) {
        projected.wireTextStale = true;
        return messages;
      }
      const delta = initial + (background ? media.flush() : "");
      if (!delta) return messages;
      if (before) {
        messages.push(
          ...wire.flushOpenAgentMedia(itemId, emittedAtMs),
          wire.startWireItem(before, emittedAtMs),
        );
      }
      messages.push(wire.agentDelta(itemId, delta, emittedAtMs));
    } else if (next.type === "reasoning") {
      const stream = new IncrementalReasoningSummary();
      projected.reasoningStream = stream;
      const { outputDelta, summaryOps } = stream.append(next.text);
      if (projected.wireStarted) {
        projected.wireTextStale = true;
        return messages;
      }
      if (!outputDelta) return messages;
      messages.push(
        ...wire.flushOpenAgentMedia(itemId, emittedAtMs),
        wire.startWireItem({ ...next, text: "" }, emittedAtMs),
        wire.startReasoningTranscript({ ...next, text: "" }, emittedAtMs),
        wire.reasoningOutputDelta(itemId, outputDelta, emittedAtMs),
        ...wire.reasoningSummaryMessages(itemId, summaryOps, emittedAtMs),
      );
    }
    return messages;
  }
  if (update.text.length === 0) return messages;
  if (next.type === "agentMessage") {
    const before = projected.wireStarted ? undefined : wire.mediaItem(previous);
    const media = wire.agentMedia(itemId);
    const delta = media.append(update.text) + (background ? media.flush() : "");
    if (projected.wireTextStale || !delta) return messages;
    if (!projected.wireStarted && before) {
      messages.push(
        ...wire.flushOpenAgentMedia(itemId, emittedAtMs),
        wire.startWireItem(before, emittedAtMs),
      );
    }
    messages.push(wire.agentDelta(itemId, delta, emittedAtMs));
  } else if (next.type === "reasoning") {
    const stream = projected.reasoningStream;
    if (!stream) throw new Error("Reasoning summary stream state is missing");
    const { outputDelta, summaryOps } = stream.append(update.text);
    if (projected.wireTextStale || !outputDelta) return messages;
    if (!projected.wireStarted) {
      messages.push(
        ...wire.flushOpenAgentMedia(itemId, emittedAtMs),
        wire.startWireItem({ ...next, text: "" }, emittedAtMs),
        wire.startReasoningTranscript({ ...next, text: "" }, emittedAtMs),
      );
    }
    messages.push(
      wire.reasoningOutputDelta(itemId, outputDelta, emittedAtMs),
      ...wire.reasoningSummaryMessages(itemId, summaryOps, emittedAtMs),
    );
  }
  return messages;
}
