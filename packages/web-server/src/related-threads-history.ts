/**
 * Strictly read-only turn projection, bound pagination cursors (including legacy full-history
 * backward pagination by turn ID anchor), and constrained Host history loading for related Threads.
 */
import { createHash } from "node:crypto";
import { basename } from "node:path";
import { z } from "zod";
import {
  REASONING_TRANSCRIPT_COMMAND,
  RELATED_THREADS_HOST_READ_METHOD,
  relatedThreadHostReadResultSchema,
  relatedThreadKindSchema,
  type RelatedThreadBodyUnavailableReason,
  type RelatedThreadImage,
  type RelatedThreadItem,
  type RelatedThreadKind,
  type RelatedThreadProjectedImageLocation,
  type RelatedThreadProjectedTurn,
  type RelatedThreadTurn,
} from "@codexhost/shared-contracts";
import { stripDelegationFooter } from "./ch-external-import-history.ts";
import type { ChHostClient } from "./ch-host-client.ts";
import {
  ChThreadView,
  imageViewProjectionKey,
  type ChItem,
  type ChThread,
  type ChTurn,
} from "./ch-thread-view.ts";
import {
  isRecord,
  nonEmptyString,
  normalizeCollabAgentToolCall,
  normalizeNativeSubAgentSpawn,
  truncateText,
} from "./collab-tool-normalize.ts";
import {
  imagePath,
  localImagePath,
  nativeUserInput,
  type NativeImage,
  type NativeImageSource,
  type NativeUserPart,
} from "./native-user-input.ts";
import { RpcError } from "./transport.ts";

export interface RelatedImageResolveContext {
  readonly kind: "userStructured" | "userEnvelope" | "imageView";
  readonly turnId: string;
  readonly itemId: string;
}

export type RelatedThreadImageResolver = (
  source: NativeImageSource,
  name?: string,
  context?: RelatedImageResolveContext,
) => Promise<RelatedThreadImage> | RelatedThreadImage;

const MAX_PAGE_IMAGES = 24;
export const MAX_PAGE_DATA_URL_BYTES = 2_000_000;

export function isAllowedInlineImageDataUrl(url: string): boolean {
  return (
    url.length <= MAX_PAGE_DATA_URL_BYTES &&
    /^data:image\/(?:png|jpeg|webp|gif);base64,/iu.test(url)
  );
}

interface PageImageBudget {
  images: number;
  dataUrlBytes: number;
}

const boundCursorSchema = z.strictObject({
  v: z.literal(1),
  scope: z.enum(["list", "read"]),
  hostId: z.string().min(1),
  epoch: z.string().min(1).nullable(),
  parentId: z.string().min(1),
  kind: relatedThreadKindSchema,
  childId: z.string().min(1).optional(),
  includeArchived: z.boolean().optional(),
  // Optional list phase when includeArchived is true: active page(s) first, then archived page(s).
  phase: z.enum(["active", "archived"]).optional(),
  // An omitted v1 mode denotes native Host pagination.
  mode: z.enum(["native", "legacy"]).optional(),
  rawCursor: z.string().min(1),
});
export type BoundCursorPayload = z.infer<typeof boundCursorSchema>;

export interface DecodedBoundCursor {
  readonly mode: "native" | "legacy";
  readonly phase?: "active" | "archived" | undefined;
  readonly rawCursor: string;
}

interface TurnsListPageResponse {
  data?: ChTurn[];
  nextCursor?: string | null;
}

export interface SafeHistoryPageResult {
  readonly turns: RelatedThreadTurn[];
  readonly nextRawCursor: string | null;
  readonly cursorMode: "native" | "legacy";
  readonly bodyUnavailableReason?: RelatedThreadBodyUnavailableReason;
}

export function encodeBoundCursor(payload: BoundCursorPayload): string {
  return Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
}

export function decodeBoundCursor(
  token: string | null | undefined,
  expected: Omit<BoundCursorPayload, "v" | "rawCursor" | "mode" | "phase">,
): DecodedBoundCursor | null {
  // The wire API uses all three forms for the first page. Never trim a nonempty token.
  if (token == null || token === "") return null;
  let parsed: BoundCursorPayload;
  try {
    const json = Buffer.from(token, "base64url").toString("utf8");
    // Buffer's decoder otherwise silently skips invalid characters in a token.
    if (Buffer.from(json, "utf8").toString("base64url") !== token)
      throw new Error("Non-canonical cursor encoding.");
    parsed = boundCursorSchema.parse(JSON.parse(json));
  } catch {
    throw new RpcError("related-thread/invalid-cursor", "Invalid pagination cursor.");
  }
  if (
    parsed.scope !== expected.scope ||
    parsed.hostId !== expected.hostId ||
    parsed.parentId !== expected.parentId ||
    parsed.kind !== expected.kind ||
    parsed.childId !== expected.childId ||
    parsed.includeArchived !== expected.includeArchived ||
    (parsed.scope === "list" && parsed.mode === "legacy") ||
    (parsed.phase !== undefined && (parsed.scope !== "list" || parsed.includeArchived !== true))
  ) {
    throw new RpcError(
      "related-thread/invalid-cursor",
      "Pagination cursor does not match the requested target or scope.",
    );
  }
  if (parsed.epoch !== expected.epoch) {
    throw new RpcError(
      "related-thread/stale-epoch",
      "Pagination cursor belongs to an earlier Host generation.",
    );
  }
  return {
    mode: parsed.mode ?? "native",
    ...(parsed.phase !== undefined ? { phase: parsed.phase } : {}),
    rawCursor: parsed.rawCursor,
  };
}

function nativeSecondsToMs(seconds: number | null | undefined): number | undefined {
  if (typeof seconds !== "number" || !Number.isFinite(seconds) || seconds < 0) return undefined;
  return seconds * 1_000;
}

function canonicalPathKey(value: string): string {
  return process.platform === "win32" ? value.replaceAll("\\", "/").toLowerCase() : value;
}

function canonicalImageKey(source: NativeImageSource): string {
  const local = imagePath(source);
  if (local !== undefined) return canonicalPathKey(local);
  return "url" in source ? source.url : source.path;
}

function defaultResolveImage(source: NativeImageSource, name?: string): RelatedThreadImage {
  const local = imagePath(source);
  const label = name ?? (local ? basename(local.replaceAll("\\", "/")) : "image");
  if ("url" in source && isAllowedInlineImageDataUrl(source.url)) {
    return { url: source.url, name: label, available: true };
  }
  return { name: label, available: false };
}

async function resolveWithBudget(
  source: NativeImageSource,
  name: string | undefined,
  context: RelatedImageResolveContext,
  resolveImage: RelatedThreadImageResolver,
  budget: PageImageBudget,
): Promise<RelatedThreadImage> {
  const local = imagePath(source);
  const fallbackLabel = name ?? (local ? basename(local.replaceAll("\\", "/")) : "image");
  if (budget.images >= MAX_PAGE_IMAGES) {
    return { name: fallbackLabel, available: false };
  }
  budget.images += 1;
  const resolved = await resolveImage(source, name, context);
  if (resolved.url !== undefined && /^data:/iu.test(resolved.url)) {
    if (
      !isAllowedInlineImageDataUrl(resolved.url) ||
      budget.dataUrlBytes + resolved.url.length > MAX_PAGE_DATA_URL_BYTES
    ) {
      return { name: resolved.name, available: false };
    }
    budget.dataUrlBytes += resolved.url.length;
  }
  return resolved;
}

interface ResolvedUserImageEntry {
  readonly image: RelatedThreadImage;
  readonly itemId: string;
  readonly index: number;
}

interface ResolvedUserMessageImages {
  readonly content: unknown;
  readonly byKey: ReadonlyMap<string, ResolvedUserImageEntry>;
}

interface ResolvedViewImageEntry {
  readonly image: RelatedThreadImage;
  readonly itemId: string;
}

/** Parse one native user input turn without recursively re-parsing user-authored request prose. */
async function extractUserMessage(
  content: unknown,
  turnId: string,
  itemId: string,
  resolveImage: RelatedThreadImageResolver,
  budget: PageImageBudget,
  resolvedImagesByKey?: Map<string, ResolvedUserImageEntry>,
): Promise<{ text: string; images: RelatedThreadImage[]; files: string[] }> {
  const entries =
    typeof content === "string"
      ? [{ type: "text", text: content }]
      : Array.isArray(content)
        ? content.map((entry) =>
            typeof entry === "string" ? { type: "text", text: entry } : entry,
          )
        : [];
  const hasStructuredImage = entries.some(
    (entry) =>
      isRecord(entry) &&
      ((entry.type === "localImage" && typeof entry.path === "string") ||
        (entry.type === "image" && typeof entry.url === "string")),
  );
  const parts = nativeUserInput(entries);
  return collectUserParts(
    parts,
    { kind: hasStructuredImage ? "userStructured" : "userEnvelope", turnId, itemId },
    resolveImage,
    budget,
    resolvedImagesByKey,
  );
}

async function collectUserParts(
  parts: readonly NativeUserPart[],
  imageContext: RelatedImageResolveContext,
  resolveImage: RelatedThreadImageResolver,
  budget: PageImageBudget,
  resolvedImagesByKey?: Map<string, ResolvedUserImageEntry>,
): Promise<{ text: string; images: RelatedThreadImage[]; files: string[] }> {
  const textParts: string[] = [];
  const rawImages: NativeImage[] = [];
  const seenImageKeys = new Set<string>();
  const rawFiles: Array<{ pathKey: string; hasLineRange: boolean; label: string }> = [];
  const seenFiles = new Set<string>();

  for (const part of parts) {
    if (part.type === "text") {
      const cleaned = stripDelegationFooter(part.text).trim();
      if (cleaned) textParts.push(cleaned);
    } else if (part.type === "nativeImage") {
      const key = canonicalImageKey(part.source);
      if (!seenImageKeys.has(key)) {
        seenImageKeys.add(key);
        rawImages.push(part);
      }
    } else if (part.type === "nativeFile") {
      const pathKey = canonicalPathKey(part.path);
      const fileKey = `${pathKey}\0${part.startLine ?? ""}\0${part.endLine ?? ""}`;
      if (!seenFiles.has(fileKey)) {
        seenFiles.add(fileKey);
        const lineSuffix =
          part.startLine !== undefined
            ? part.endLine !== undefined && part.endLine !== part.startLine
              ? `:${part.startLine}-${part.endLine}`
              : `:${part.startLine}`
            : "";
        rawFiles.push({
          pathKey,
          hasLineRange: part.startLine !== undefined || part.endLine !== undefined,
          label: `${part.name}${lineSuffix}`,
        });
      }
    }
  }

  const images: RelatedThreadImage[] = [];
  for (const img of rawImages) {
    const resolved = await resolveWithBudget(
      img.source,
      img.name,
      imageContext,
      resolveImage,
      budget,
    );
    const index = images.length;
    images.push(resolved);
    resolvedImagesByKey?.set(canonicalImageKey(img.source), {
      image: resolved,
      itemId: imageContext.itemId,
      index,
    });
  }
  return {
    text: textParts.join("\n").trim(),
    images,
    files: rawFiles
      .filter((file) => file.hasLineRange || !seenImageKeys.has(file.pathKey))
      .map((file) => file.label),
  };
}

function extractToolOutputText(item: ChItem): string {
  if (typeof item.error === "string") return item.error;
  if (isRecord(item.error) && typeof item.error.message === "string") return item.error.message;
  if (typeof item.result === "string") return item.result;
  if (isRecord(item.result) && Array.isArray(item.result.content)) {
    const texts = item.result.content
      .map((entry) => (isRecord(entry) && typeof entry.text === "string" ? entry.text : ""))
      .filter(Boolean);
    if (texts.length > 0) return texts.join("\n");
  }
  if (item.result !== undefined) {
    try {
      return JSON.stringify(item.result);
    } catch {
      return "";
    }
  }
  if (item.type === "dynamicToolCall" && Array.isArray(item.contentItems)) {
    return item.contentItems
      .flatMap((entry) =>
        isRecord(entry) && entry.type === "inputText" && typeof entry.text === "string"
          ? [entry.text]
          : [],
      )
      .join("\n");
  }
  return "";
}

function projectTurnWithMainView(
  turn: ChTurn,
  threadShell: ChThread | undefined,
  harnessId: string,
  resolvedUserMessages: readonly ResolvedUserMessageImages[],
  resolvedViewImages: ReadonlyMap<string, ResolvedViewImageEntry>,
): RelatedThreadProjectedTurn | undefined {
  try {
    const shell: ChThread = threadShell
      ? { ...threadShell, turns: [] }
      : {
          id: `related-${turn.id}`,
          preview: "",
          modelProvider: harnessId === "codex" ? "openai" : "codexhost",
          createdAt: turn.startedAt ?? 0,
          updatedAt: turn.completedAt ?? turn.startedAt ?? 0,
          status: { type: "idle" },
          cwd: "",
          turns: [],
        };
    let turnTime: { start: number | null; end: number | null } | undefined;
    let turnChanges: unknown[] | undefined;
    const images: Record<string, RelatedThreadImage> = {};
    const imageLocations: Record<string, RelatedThreadProjectedImageLocation> = {};
    let imageCounter = 0;
    const nextAttachmentId = () => `rt-img:${turn.id}:${String(++imageCounter)}`;
    let userMessageCursor = 0;
    const resolveUserMessageImages = (
      content: unknown[],
    ): ResolvedUserMessageImages | undefined => {
      const next = resolvedUserMessages[userMessageCursor];
      if (next && next.content === content) {
        userMessageCursor += 1;
        return next;
      }
      const matchIndex = resolvedUserMessages.findIndex(
        (entry, index) => index >= userMessageCursor && entry.content === content,
      );
      if (matchIndex >= 0) {
        userMessageCursor = matchIndex + 1;
        return resolvedUserMessages[matchIndex];
      }
      if (next) {
        userMessageCursor += 1;
        return next;
      }
      return undefined;
    };
    const view = new ChThreadView(
      shell,
      harnessId,
      (_id, key, value) => {
        if (key === "codexhostTurnTimes" && isRecord(value)) {
          const entry = value["1"];
          if (isRecord(entry)) {
            turnTime = {
              start: typeof entry.start === "number" ? entry.start : null,
              end: typeof entry.end === "number" ? entry.end : null,
            };
          }
        } else if (key === "codexhostTurnChanges" && isRecord(value)) {
          const entry = value["1"];
          if (Array.isArray(entry)) turnChanges = entry;
        }
      },
      0,
      0,
      () => false,
      (content) => {
        const messageImages = resolveUserMessageImages(content);
        const attachmentIdByKey = new Map<string, string>();
        return nativeUserInput(content).map((part) => {
          if (part.type === "other") return part.value;
          if (part.type === "text") return { ...part, text: stripDelegationFooter(part.text) };
          if (part.type === "nativeFile") {
            const hash = createHash("sha256")
              .update(JSON.stringify([turn.id, part]))
              .digest("hex")
              .slice(0, 16);
            return {
              type: "file",
              attachment: {
                attachmentId: `rt-file:${hash}`,
                name: part.name,
                nativePath: part.path,
                bytes: 0,
                mediaType: "application/octet-stream",
                ...(part.startLine !== undefined
                  ? { startLine: part.startLine, endLine: part.endLine }
                  : {}),
              },
            };
          }
          const key = canonicalImageKey(part.source);
          const resolvedEntry = messageImages?.byKey.get(key);
          // Deduplicate repeated references within one message so projected.images stays within page budget.
          let attachmentId = attachmentIdByKey.get(key);
          if (attachmentId === undefined) {
            attachmentId = nextAttachmentId();
            attachmentIdByKey.set(key, attachmentId);
            if (resolvedEntry) {
              images[attachmentId] = resolvedEntry.image;
              imageLocations[attachmentId] = {
                itemId: resolvedEntry.itemId,
                index: resolvedEntry.index,
              };
            }
          }
          return {
            type: "image",
            attachment: {
              attachmentId,
              name: resolvedEntry?.image.name ?? part.name ?? "image",
              mediaType: "image/png",
              bytes: 0,
              width: 64,
              height: 64,
            },
          };
        });
      },
      (_path, projectionKey) => {
        const resolvedEntry = resolvedViewImages.get(projectionKey);
        const attachmentId = nextAttachmentId();
        if (resolvedEntry) {
          images[attachmentId] = resolvedEntry.image;
          imageLocations[attachmentId] = { itemId: resolvedEntry.itemId };
        }
        return {
          attachmentId,
          name: resolvedEntry?.image.name ?? "image",
          mediaType: "image/png",
          bytes: 0,
          width: 64,
          height: 64,
        };
      },
    );
    view.update({ ...shell, turns: [turn] });
    const anchorTs = nativeSecondsToMs(turn.startedAt) ?? nativeSecondsToMs(turn.completedAt) ?? 0;
    const attemptMap = new Map<string, string>();
    const stableAttemptId = (raw: string): string => {
      let mapped = attemptMap.get(raw);
      if (mapped === undefined) {
        mapped = `rt-attempt:${turn.id}:${String(attemptMap.size + 1)}`;
        attemptMap.set(raw, mapped);
      }
      return mapped;
    };
    const stableEvents = view.log.events.map((rawEvent) => {
      const ev = rawEvent as unknown as Record<string, unknown>;
      const seqNum = typeof ev.seq === "number" ? ev.seq : 0;
      const rawData = isRecord(ev.data) ? { ...ev.data } : undefined;
      if (rawData) {
        if (typeof rawData.attemptId === "string") {
          rawData.attemptId = stableAttemptId(rawData.attemptId);
        }
        if (typeof rawData.id === "string") {
          rawData.id = `rt-msg:${turn.id}:${String(seqNum)}`;
        }
        if (isRecord(rawData.message)) {
          const msg = { ...rawData.message };
          if (typeof msg.id === "string") msg.id = `rt-msg:${turn.id}:${String(seqNum)}`;
          if (typeof msg.timestamp === "number") msg.timestamp = anchorTs;
          rawData.message = msg;
        }
      }
      return {
        ...ev,
        time: anchorTs,
        ...(rawData !== undefined ? { data: rawData } : {}),
      };
    });
    return {
      events: stableEvents,
      ...(turnTime ? { turnTime } : {}),
      ...(turnChanges && turnChanges.length > 0 ? { turnChanges } : {}),
      ...(Object.keys(images).length > 0 ? { images } : {}),
      ...(Object.keys(imageLocations).length > 0 ? { imageLocations } : {}),
    };
  } catch {
    return undefined;
  }
}

export async function projectReadOnlyTurn(
  turn: ChTurn,
  resolveImage: RelatedThreadImageResolver = defaultResolveImage,
  budget: PageImageBudget = { images: 0, dataUrlBytes: 0 },
  context?: { readonly thread?: ChThread; readonly harnessId?: string },
): Promise<RelatedThreadTurn> {
  const reasoningPreviewIds = new Set<string>();
  for (const item of turn.items ?? []) {
    if (item.type === "reasoning" && typeof item.id === "string" && item.id.endsWith("-summary")) {
      reasoningPreviewIds.add(item.id.slice(0, -"-summary".length));
    }
  }

  const resolvedUserMessages: ResolvedUserMessageImages[] = [];
  const resolvedViewImages = new Map<string, ResolvedViewImageEntry>();
  const items: RelatedThreadItem[] = [];
  for (const item of turn.items ?? []) {
    const itemId = String(item.id ?? "");
    switch (item.type) {
      case "userMessage": {
        const byKey = new Map<string, ResolvedUserImageEntry>();
        const user = await extractUserMessage(
          item.content,
          turn.id,
          itemId,
          resolveImage,
          budget,
          byKey,
        );
        resolvedUserMessages.push({ content: item.content, byKey });
        if (user.text || user.images.length > 0 || user.files.length > 0) {
          items.push({
            type: "userMessage",
            itemId,
            text: truncateText(user.text),
            ...(user.images.length > 0 ? { images: user.images } : {}),
            ...(user.files.length > 0 ? { files: user.files } : {}),
          });
        }
        break;
      }
      case "imageView": {
        const path = typeof item.path === "string" ? localImagePath(item.path) : undefined;
        if (path !== undefined) {
          const resolved = await resolveWithBudget(
            { path },
            undefined,
            { kind: "imageView", turnId: turn.id, itemId },
            resolveImage,
            budget,
          );
          resolvedViewImages.set(imageViewProjectionKey(turn.id, itemId), {
            image: resolved,
            itemId,
          });
          items.push({
            type: "imageView",
            itemId,
            image: resolved,
          });
        }
        break;
      }
      case "plan": {
        if (typeof item.text === "string" && item.text.trim()) {
          items.push({ type: "agentMessage", itemId, text: truncateText(item.text) });
        }
        break;
      }
      case "agentMessage": {
        const text = String(item.codexhostNativeText ?? item.text ?? "");
        if (text.trim()) {
          const phase =
            item.phase === "commentary" || item.phase === "final_answer" || item.phase === "final"
              ? item.phase
              : undefined;
          items.push({
            type: "agentMessage",
            itemId,
            text: truncateText(text),
            ...(phase ? { phase } : {}),
          });
        }
        break;
      }
      case "reasoning": {
        const text = [
          ...(Array.isArray(item.summary) ? item.summary : []),
          ...(Array.isArray(item.content) ? item.content : []),
        ]
          .filter((value): value is string => typeof value === "string")
          .join("\n\n")
          .trim();
        if (text) {
          items.push({ type: "reasoning", itemId, text: truncateText(text, 16_000) });
        }
        break;
      }
      case "commandExecution": {
        const command = String(item.command ?? "");
        if (
          command === REASONING_TRANSCRIPT_COMMAND &&
          itemId.endsWith("-transcript") &&
          reasoningPreviewIds.has(itemId.slice(0, -"-transcript".length))
        ) {
          break;
        }
        items.push({
          type: "commandExecution",
          itemId,
          command: truncateText(command, 4_000),
          cwd: typeof item.cwd === "string" ? item.cwd : "",
          output: truncateText(String(item.aggregatedOutput ?? "")),
          exitCode: typeof item.exitCode === "number" ? item.exitCode : null,
          status: nonEmptyString(item.status) ?? "completed",
        });
        break;
      }
      case "mcpToolCall":
      case "dynamicToolCall": {
        const toolName =
          nonEmptyString(item.tool) ??
          nonEmptyString(item.name) ??
          (item.type === "mcpToolCall" ? "mcp" : "tool");
        const namespace = nonEmptyString(
          item.type === "mcpToolCall" ? item.server : item.namespace,
        );
        let argumentsSummary: string | undefined;
        if (item.arguments !== undefined) {
          try {
            argumentsSummary = truncateText(JSON.stringify(item.arguments), 4_000);
          } catch {
            argumentsSummary = undefined;
          }
        }
        const outputText = extractToolOutputText(item);
        items.push({
          type: "toolExecution",
          itemId,
          toolName,
          ...(namespace ? { namespace } : {}),
          ...(argumentsSummary ? { argumentsSummary } : {}),
          ...(outputText ? { outputText: truncateText(outputText) } : {}),
          status: nonEmptyString(item.status) ?? "completed",
        });
        break;
      }
      case "webSearch": {
        items.push({
          type: "toolExecution",
          itemId,
          toolName: "web_search",
          ...(typeof item.query === "string"
            ? { argumentsSummary: truncateText(item.query, 2_000) }
            : {}),
          status: nonEmptyString(item.status) ?? "completed",
        });
        break;
      }
      case "fileChange": {
        const paths = Array.isArray(item.changes)
          ? item.changes
              .map((change) =>
                isRecord(change) && typeof change.path === "string" ? change.path : "",
              )
              .filter(Boolean)
          : [];
        items.push({
          type: "fileChange",
          itemId,
          paths,
          status: nonEmptyString(item.status) ?? "completed",
        });
        break;
      }
      case "collabAgentToolCall": {
        items.push(normalizeCollabAgentToolCall(item));
        break;
      }
      case "subAgentActivity": {
        const spawn = normalizeNativeSubAgentSpawn(item);
        if (spawn) items.push(spawn);
        break;
      }
      case "contextCompaction": {
        items.push({ type: "contextCompaction", itemId });
        break;
      }
      default:
        break;
    }
  }

  const startedAt = nativeSecondsToMs(turn.startedAt);
  const completedAt = nativeSecondsToMs(turn.completedAt);
  const projected = projectTurnWithMainView(
    turn,
    context?.thread,
    context?.harnessId ?? "codex",
    resolvedUserMessages,
    resolvedViewImages,
  );
  return {
    id: turn.id,
    status: turn.status,
    ...(startedAt !== undefined ? { startedAt } : {}),
    ...(completedAt !== undefined ? { completedAt } : {}),
    ...(turn.error?.message ? { errorMessage: turn.error.message } : {}),
    items,
    ...(projected ? { projected } : {}),
  };
}

/**
 * Paginate backward through a chronological legacy Turn list using a stable Turn ID anchor.
 * Returns chronological turns for the requested window plus the next older Turn ID anchor (if any).
 */
async function projectTurnsSequentially(
  turns: readonly ChTurn[],
  resolveImage: RelatedThreadImageResolver,
  context?: { readonly thread?: ChThread; readonly harnessId?: string },
): Promise<RelatedThreadTurn[]> {
  const budget: PageImageBudget = { images: 0, dataUrlBytes: 0 };
  const projected: RelatedThreadTurn[] = [];
  for (const turn of turns) {
    projected.push(await projectReadOnlyTurn(turn, resolveImage, budget, context));
  }
  return projected;
}

export async function paginateLegacyTurns(
  allTurns: readonly ChTurn[],
  cursor: DecodedBoundCursor | null,
  limit: number,
  resolveImage: RelatedThreadImageResolver = defaultResolveImage,
  context?: { readonly thread?: ChThread; readonly harnessId?: string },
): Promise<SafeHistoryPageResult> {
  if (cursor !== null) {
    if (cursor.mode !== "legacy") {
      throw new RpcError(
        "related-thread/invalid-cursor",
        "Native pagination cursor cannot be used with legacy history.",
      );
    }
    const anchorIdx = allTurns.findIndex((turn) => turn.id === cursor.rawCursor);
    if (anchorIdx < 0) {
      throw new RpcError(
        "related-thread/invalid-cursor",
        "Legacy pagination anchor is no longer present in history.",
      );
    }
    const start = Math.max(0, anchorIdx - limit);
    const slice = allTurns.slice(start, anchorIdx);
    const nextRawCursor = start > 0 && slice[0] ? slice[0].id : null;
    return {
      turns: await projectTurnsSequentially(slice, resolveImage, context),
      nextRawCursor,
      cursorMode: "legacy",
    };
  }

  const start = Math.max(0, allTurns.length - limit);
  const slice = allTurns.slice(start);
  const nextRawCursor = start > 0 && slice[0] ? slice[0].id : null;
  return {
    turns: await projectTurnsSequentially(slice, resolveImage, context),
    nextRawCursor,
    cursorMode: "legacy",
  };
}

function hostErrorCode(error: unknown): unknown {
  if (error instanceof RpcError && error.code === "host/rejected" && isRecord(error.details)) {
    return error.details.hostCode;
  }
  return isRecord(error) ? error.code : undefined;
}

/** Only a missing method permits legacy relation verification; regular Host refusals stay final. */
export function isRelatedHostReadMethodUnavailable(error: unknown): boolean {
  return (
    hostErrorCode(error) === -32601 ||
    (error instanceof RpcError &&
      (error.code === "host/method-unavailable" ||
        error.code === "gateway/not-found" ||
        error.code === "gateway/unknown-method"))
  );
}

function isExternalHistoryTurn(value: unknown): value is ChTurn {
  return (
    isRecord(value) &&
    typeof value.id === "string" &&
    value.id.length > 0 &&
    typeof value.status === "string" &&
    Array.isArray(value.items) &&
    value.items.every((item: unknown) => isRecord(item) && typeof item.type === "string")
  );
}

/**
 * Read one strictly read-only history page for a verified related Thread:
 * - External Threads ALWAYS go through the constrained Host `codexhost/relatedThreads/hostRead`
 *   endpoint (in-memory or no-resume `adapter.readSnapshot` only; NEVER `resolveExternalThread` or
 *   `adapter.open({ kind: "resume" })`; rejects Side Chats with unknown inheritedTurnCount boundary).
 * - Official Threads use read-only `thread/turns/list` (paginated) or `thread/read(includeTurns: true)`
 *   with turn-ID backward pagination (legacy) — NEVER `thread/resume`.
 */
export async function readSafeRelatedHistoryPage(input: {
  host: ChHostClient;
  thread: ChThread;
  parentId: string;
  kind: RelatedThreadKind;
  owner: "codex" | "external";
  harnessId?: string;
  cursor: DecodedBoundCursor | null;
  limit: number;
  resolveImage?: RelatedThreadImageResolver;
}): Promise<SafeHistoryPageResult> {
  const { host, thread, owner, cursor, limit } = input;
  const resolveImage = input.resolveImage ?? defaultResolveImage;
  const projectionContext = { thread, harnessId: input.harnessId ?? "codex" };

  if (owner === "external") {
    if (cursor !== null && cursor.mode !== "native") {
      throw new RpcError(
        "related-thread/invalid-cursor",
        "Legacy pagination cursor cannot be used with constrained Host history.",
      );
    }

    let raw: unknown;
    try {
      raw = await host.request(RELATED_THREADS_HOST_READ_METHOD, {
        mode: "readHistory",
        parentId: input.parentId,
        childId: thread.id,
        kind: input.kind,
        ...(cursor ? { cursor: cursor.rawCursor } : {}),
        limit,
      });
    } catch (error) {
      // The previous Host recognized hostRead, but accepted only the old threadId-only shape.
      const legacyParams =
        hostErrorCode(error) === -32602 &&
        error instanceof Error &&
        error.message === "Invalid related-thread hostRead params";
      if (!isRelatedHostReadMethodUnavailable(error) && !legacyParams) throw error;
      return {
        turns: [],
        nextRawCursor: null,
        cursorMode: "native",
        bodyUnavailableReason: "cold-read-unsupported",
      };
    }

    const parsed = relatedThreadHostReadResultSchema.safeParse(raw);
    if (!parsed.success || parsed.data.mode !== "readHistory") {
      throw new RpcError("related-thread/history-invalid", "Invalid scoped Host history reply.");
    }
    const page = parsed.data;
    if (page.owner !== "external") {
      throw new RpcError("related-thread/ownership-mismatch", "Related Thread owner changed.");
    }
    if (!page.bodyAvailable) {
      return {
        turns: [],
        nextRawCursor: null,
        cursorMode: "native",
        bodyUnavailableReason: page.reason ?? "cold-read-unsupported",
      };
    }
    const data = page.data;
    if (!data.every(isExternalHistoryTurn)) {
      throw new RpcError("related-thread/history-invalid", "Invalid Turn in scoped Host history.");
    }
    const nextCursor = page.nextCursor;
    if (nextCursor !== null && (typeof nextCursor !== "string" || !nextCursor.length)) {
      throw new RpcError("related-thread/invalid-cursor", "Invalid scoped Host history cursor.");
    }
    if ((nextCursor && nextCursor === cursor?.rawCursor) || (!data.length && nextCursor)) {
      throw new RpcError(
        "related-thread/invalid-cursor",
        "Host read-only history cursor did not advance.",
      );
    }
    if (new Set(data.map((turn) => turn.id)).size !== data.length) {
      throw new RpcError(
        "related-thread/history-invalid",
        "Host read-only history repeated a Turn within one page.",
      );
    }
    return {
      turns: await projectTurnsSequentially([...data].reverse(), resolveImage, projectionContext),
      nextRawCursor: nextCursor,
      cursorMode: "native",
    };
  }

  // Official Codex Thread (paginated or legacy)
  if (thread.historyMode !== "legacy") {
    if (cursor !== null && cursor.mode !== "native") {
      throw new RpcError(
        "related-thread/invalid-cursor",
        "Legacy pagination cursor cannot be used with paginated history.",
      );
    }
    const page = await host.request<TurnsListPageResponse>("thread/turns/list", {
      threadId: thread.id,
      cursor: cursor?.rawCursor ?? null,
      limit,
      sortDirection: "desc",
      itemsView: "full",
    });
    const data = page.data ?? [];
    if (
      (page.nextCursor && page.nextCursor === cursor?.rawCursor) ||
      (!data.length && page.nextCursor)
    ) {
      throw new RpcError(
        "related-thread/invalid-cursor",
        "Host thread/turns/list cursor did not advance.",
      );
    }
    if (new Set(data.map((turn) => turn.id)).size !== data.length) {
      throw new RpcError(
        "related-thread/history-invalid",
        "Host thread/turns/list repeated a Turn within one page.",
      );
    }
    return {
      turns: await projectTurnsSequentially([...data].reverse(), resolveImage, projectionContext),
      nextRawCursor:
        typeof page.nextCursor === "string" && page.nextCursor.length > 0 ? page.nextCursor : null,
      cursorMode: "native",
    };
  }

  // Official legacy non-paginated Thread: read via read-only `thread/read` and paginate by Turn ID anchor.
  const full = await host.request<{ thread?: ChThread }>("thread/read", {
    threadId: thread.id,
    includeTurns: true,
  });
  if (!full.thread || full.thread.id !== thread.id) {
    throw new RpcError("related-thread/history-invalid", "Host returned mismatched Thread turns.");
  }
  const allTurns = full.thread.turns ?? [];
  if (new Set(allTurns.map((turn) => turn.id)).size !== allTurns.length) {
    throw new RpcError("related-thread/history-invalid", "Host returned duplicate Turn IDs.");
  }
  return await paginateLegacyTurns(allTurns, cursor, limit, resolveImage, projectionContext);
}
