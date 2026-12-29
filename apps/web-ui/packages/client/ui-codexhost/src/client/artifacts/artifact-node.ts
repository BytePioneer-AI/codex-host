/** Conversation node projection for 1:1 chat artifact events (`source.kind === "codexhost-artifact-event"`). */
import {
  ARTIFACT_EVENT_SOURCE_KIND,
  ARTIFACT_KINDS,
  ARTIFACT_STREAM_ACTIONS,
  type ArtifactKind,
  type ArtifactStreamAction,
} from "@codexhost/shared-contracts/artifacts";
import type {} from "@deepseek-ai/dsh-client-ui-chat/client";
import type { ConversationNodeDefinition } from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { SessionEvent } from "@deepseek-ai/dsh-session/types";

export interface ArtifactChatData {
  readonly eventId?: string | undefined;
  readonly artifactId: string;
  readonly version: number;
  readonly previousVersion?: number | undefined;
  readonly restoredFromVersion?: number | undefined;
  readonly action: ArtifactStreamAction;
  readonly kind: ArtifactKind;
  readonly title: string;
  readonly summary?: string | undefined;
  readonly hostId?: string | undefined;
  readonly time: number;
}

declare module "@deepseek-ai/dsh-client-ui-chat/client" {
  interface ChatNodeDataMap {
    /** Compact deliverable write card in conversation stream. */
    artifact: ArtifactChatData;
  }
}

interface ArtifactNodeState extends ArtifactChatData {
  readonly seq: number;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isAppendSurface(event: SessionEvent): boolean {
  return "surfaceOp" in event && event.surfaceOp === "append";
}

function parseArtifactKind(value: unknown): ArtifactKind {
  return typeof value === "string" && (ARTIFACT_KINDS as readonly string[]).includes(value)
    ? (value as ArtifactKind)
    : "document";
}

function parseStreamAction(value: unknown): ArtifactStreamAction {
  return typeof value === "string" && (ARTIFACT_STREAM_ACTIONS as readonly string[]).includes(value)
    ? (value as ArtifactStreamAction)
    : "created";
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 ? value : undefined;
}

function nonEmptyString(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined;
}

function parseFallbackJson(text: string): Record<string, unknown> | null {
  if (!text.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(text);
    return isRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function parseArtifactEventSource(
  source: unknown,
  fallbackText = "",
): Omit<ArtifactChatData, "time"> | null {
  if (!isRecord(source) || source.kind !== ARTIFACT_EVENT_SOURCE_KIND) return null;
  const fallback = parseFallbackJson(fallbackText);
  const artifactId = nonEmptyString(source.artifactId) ?? nonEmptyString(fallback?.artifactId);
  if (artifactId === undefined) return null;

  const version = positiveInt(source.version) ?? positiveInt(fallback?.version) ?? 1;
  const action = parseStreamAction(source.action ?? fallback?.action);
  const kind = parseArtifactKind(source.artifactKind ?? source.type ?? fallback?.kind);
  const title = nonEmptyString(source.title) ?? nonEmptyString(fallback?.title) ?? artifactId;
  const summary = nonEmptyString(source.summary) ?? nonEmptyString(fallback?.summary);
  const hostId = nonEmptyString(source.hostId) ?? nonEmptyString(fallback?.hostId);
  const eventId = nonEmptyString(source.eventId) ?? nonEmptyString(fallback?.id);
  const previousVersion =
    positiveInt(source.previousVersion) ??
    positiveInt(fallback?.previousVersion) ??
    (action === "updated" && version > 1 ? version - 1 : undefined);
  const restoredFromVersion =
    positiveInt(source.restoredFromVersion) ?? positiveInt(fallback?.restoredFromVersion);

  return {
    ...(eventId !== undefined ? { eventId } : {}),
    artifactId,
    version,
    ...(previousVersion !== undefined ? { previousVersion } : {}),
    ...(restoredFromVersion !== undefined ? { restoredFromVersion } : {}),
    action,
    kind,
    title,
    ...(summary !== undefined ? { summary } : {}),
    ...(hostId !== undefined ? { hostId } : {}),
  };
}

/** Conversation node definition projecting `codexhost-artifact-event` messages into `artifact` nodes. */
export const artifactNodeDefinition: ConversationNodeDefinition<ArtifactNodeState> = {
  kind: ARTIFACT_EVENT_SOURCE_KIND,
  target: "chat",
  match: (event) => {
    if (event.type !== "user/message" || !isAppendSurface(event)) return null;
    const parsed = parseArtifactEventSource(event.data.source);
    return parsed === null ? null : { id: String(event.data.id), role: "start" };
  },
  start: (_context, match) => {
    if (match.event.type !== "user/message") {
      throw new Error("codexhost-artifact-event start requires user/message");
    }
    const event = match.event;
    const block = event.data.content.find((item) => item.type === "text");
    const parsed = parseArtifactEventSource(event.data.source, block?.text ?? "");
    if (parsed === null) {
      throw new Error("codexhost-artifact-event start requires an artifact event source");
    }
    return {
      seq: event.seq,
      time: event.time,
      ...parsed,
    };
  },
  update: (context) => context.state,
  buildViewNode: (context) => {
    if (context.state === undefined) return null;
    const { seq, ...data } = context.state;
    return {
      key: context.key,
      kind: "artifact",
      id: context.id,
      target: "chat",
      anchorSeq: seq,
      location: context.start?.location ?? { kind: "unresolved" },
      visibility: "visible",
      data,
    };
  },
};
