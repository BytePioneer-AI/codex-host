/** In-memory projection of the CH protocol onto the existing Web UI wire format. */
import { createHash } from "node:crypto";
import {
  REASONING_TRANSCRIPT_COMMAND,
  WEB_ACTIVE_TURN_PROJECTION,
  WEB_THREAD_PROGRESS_PROJECTION,
  clientItemTruncationSchema,
  measureTruncatedDiffStats,
  webToolOutputPreviews,
  type THREAD_STEER_STRICT_TARGET_FIELD,
  type ClientChannelEvent,
  type ClientFileOperation,
  type ClientItemTruncation,
  type ClientTruncatedDiffStats,
  type ClientThreadImportSource,
  type ThreadRoleSnapshot,
  type ClientThreadSnapshot,
  type NativeThreadProgress,
  type WebFileDiff,
  type WebToolOutputPreview,
  type WebToolOutputReference,
  type WebTurnFileSummary,
} from "@codexhost/shared-contracts";
import { externalImportHistoryItems } from "./ch-external-import-history.ts";
import { isNativeResumeMessage } from "./ch-resume.ts";
import { projectGeneratedImage } from "./generated-images.ts";
import { nativeBrowserCommentary } from "./native-browser-commentary.ts";
import { nativeHeartbeatText } from "./native-heartbeat.ts";
import {
  normalizeCollabAgentToolCall,
  normalizeNativeSubAgentSpawn,
} from "./collab-tool-normalize.ts";
import { conversationItems } from "./ch-file-operations.ts";
import { SessionLog, type ProjectionListener, type WireEvent } from "./session-log.ts";
import { threadListTitle } from "./ch-thread-title.ts";
import { threadRecencyMs } from "./ch-thread-time.ts";
import { summarizeTurnDiffs, type SummarizableFileDiff } from "./ch-turn-changes.ts";
import { RpcError } from "./transport.ts";
import { localImagePath, nativeUserInput, type NativeUserPart } from "./native-user-input.ts";
import {
  HOST_TRUNCATED_VERSION_PREFIX,
  TOOL_OUTPUT_LIMIT,
  TOOL_OUTPUT_PREVIEW,
  compactLogToolOutputs,
  previewToolText,
  resolveToolOutput,
} from "./tool-output.ts";
import {
  MAX_TOOL_TEXT,
  TurnProjector,
  diffTexts,
  type HostFileChange,
  type HostItem,
  type HostItemOutcome,
  type TurnOutcomeShape,
} from "./projector.ts";

export interface ChItem {
  id: string;
  type: string;
  [key: string]: unknown;
}
export interface ChTurn {
  id: string;
  status: string;
  items: ChItem[];
  codexhostFileOperations?: ClientFileOperation[] | undefined;
  codexhostTurnOutcome?: ClientThreadSnapshot["turnsPage"]["data"][number]["codexhostTurnOutcome"];
  /** Native Turn boundaries in Unix seconds. */
  startedAt?: number | null;
  completedAt?: number | null;
  error?: { message?: string | undefined } | null | undefined;
  /** Host snapshot fingerprint of a completed Turn; absent from paginated reads. */
  fingerprint?: string | undefined;
}
export interface ChThread {
  id: string;
  cwd: string;
  modelProvider: string;
  archived?: boolean;
  workspaceKind?: "projectless";
  projectId?: string | null;
  name?: string | null | undefined;
  preview?: string | undefined;
  createdAt: number;
  updatedAt: number;
  recencyAt?: number | null | undefined;
  status: { type: string; activeFlags?: readonly string[] };
  turns: ChTurn[];
  historyMode?: "legacy" | "paginated";
  parentThreadId?: string | null;
  attachedToThreadId?: string | null;
  ephemeral?: boolean;
  source?: unknown;
  threadSource?: string | null;
  model?: string | null;
  reasoningEffort?: string | null;
  agentNickname?: string | null;
  agentRole?: string | null;
  agentPath?: string | null;
  forkedFromId?: string | null;
  canAcceptDirectInput?: boolean;
  [THREAD_STEER_STRICT_TARGET_FIELD]?: boolean;
  codexhostImportSource?: ClientThreadImportSource | undefined;
  /** Volatile progress of the active native Turn; never persisted with history. */
  codexhostProgress?: NativeThreadProgress | undefined;
  /** Role identity copied when the Thread started; the Role itself may later change or vanish. */
  roleSnapshot?: ThreadRoleSnapshot | undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function fileChangeKind(value: unknown): HostFileChange["kind"] {
  const type = typeof value === "string" ? value : isRecord(value) ? value.type : undefined;
  if (type === "add" || type === "create") return "add";
  if (type === "delete") return "delete";
  return "update";
}

function fileChangeDiff(value: Record<string, unknown>): string {
  if (typeof value.diff === "string") return value.diff;
  if (typeof value.unifiedDiff === "string") return value.unifiedDiff;
  return "";
}

function truncatedDiffStatsByIndex(
  truncation: ClientItemTruncation | undefined,
): Map<number, ClientTruncatedDiffStats> | undefined {
  if (!truncation) return undefined;
  let byIndex: Map<number, ClientTruncatedDiffStats> | undefined;
  for (const field of truncation.fields) {
    if (
      field.diffStats &&
      field.path.length === 3 &&
      field.path[0] === "changes" &&
      typeof field.path[1] === "number" &&
      (field.path[2] === "diff" || field.path[2] === "unifiedDiff")
    ) {
      byIndex ??= new Map();
      byIndex.set(field.path[1], field.diffStats);
    }
  }
  return byIndex;
}

function hostFileChanges(value: unknown, truncation?: ClientItemTruncation): HostFileChange[] {
  if (!Array.isArray(value)) return [];
  const statsByIndex = truncatedDiffStatsByIndex(truncation);
  const changes: HostFileChange[] = [];
  for (let index = 0; index < value.length; index += 1) {
    const candidate = value[index];
    if (!isRecord(candidate)) continue;
    const truncatedStats = statsByIndex?.get(index);
    changes.push({
      path: typeof candidate.path === "string" ? candidate.path : "",
      kind: fileChangeKind(candidate.kind),
      unifiedDiff: fileChangeDiff(candidate),
      ...(truncatedStats ? { truncatedStats } : {}),
    });
  }
  return changes;
}

function hasFileChangePath(item: Extract<HostItem, { type: "fileChange" }>): boolean {
  return item.changes.some((change) => change.path.trim() !== "");
}

function hasBrowserSurface(item: ChItem): boolean {
  if (item.server !== "cua_repl" || item.tool !== "js" || !isRecord(item.result)) return false;
  const meta = item.result._meta ?? item.result.meta;
  if (!isRecord(meta)) return false;
  const surface = meta["codex/toolSurface"];
  return (
    (isRecord(surface) && surface.kind === "browserUse") ||
    meta["codex/browserUse"] === true ||
    isRecord(meta.browser_use)
  );
}

/** The text an MCP result or error carries; non-text blocks keep their JSON form. */
function mcpResultText(item: ChItem): string {
  if (isRecord(item.error) && typeof item.error.message === "string") return item.error.message;
  if (!isRecord(item.result) || !Array.isArray(item.result.content)) return "";
  return item.result.content
    .map((block) =>
      isRecord(block) && block.type === "text" && typeof block.text === "string"
        ? block.text
        : JSON.stringify(block),
    )
    .join("\n");
}

const BROWSER_ACCESS_HOST_UNAVAILABLE = "The browser access host is unavailable";
const BROWSER_ACCESS_DESKTOP_HINT =
  "Browser tools require the official Codex Desktop. In the standalone desktop app, open CodexHost Settings → General → Open official Codex Desktop (or run `codexhost launch` on the host machine to attach the official Desktop), then retry.";

/** Native browser tools need an attached Codex Desktop; show that dependency beside the raw error. */
export function withBrowserAccessHint(text: string): string {
  if (
    !text.includes(BROWSER_ACCESS_HOST_UNAVAILABLE) ||
    text.includes(BROWSER_ACCESS_DESKTOP_HINT)
  ) {
    return text;
  }
  return `${text}\n\n${BROWSER_ACCESS_DESKTOP_HINT}`;
}

/** Stable identity for one native imageView observation within a Thread. */
export function imageViewProjectionKey(turnId: string, itemId: string): string {
  return JSON.stringify([turnId, itemId]);
}

/** Encode a local image path for a Markdown destination without changing its path semantics. */
function markdownImageDestination(path: string): string {
  return encodeURI(path.replace(/\\/gu, "/")).replace(
    /[()<>#?]/gu,
    (character) => `%${character.charCodeAt(0).toString(16).toUpperCase()}`,
  );
}

/** Escape a local filename for the image's Markdown alt text. */
function markdownImageAlt(path: string): string {
  const name = path.split(/[\\/]/u).pop() ?? "image";
  return name.replace(/[\\[\]]/gu, (character) => `\\${character}`);
}

function isFinalAgentPhase(value: unknown): boolean {
  return value === "final" || value === "final_answer";
}

function agentItemText(item: ChItem): string {
  const text = item.codexhostNativeText ?? item.text;
  return typeof text === "string" && text.trim() ? text : "";
}

function isSynchronousToolItem(item: ChItem): boolean {
  return item.type !== "agentMessage" && item.type !== "userMessage" && item.type !== "reasoning";
}

function isReasoningTranscriptTwin(
  item: ChItem,
  reasoningPreviewIds: ReadonlySet<string>,
): boolean {
  return (
    item.type === "commandExecution" &&
    item.command === REASONING_TRANSCRIPT_COMMAND &&
    reasoningPreviewIds.has(`${item.id}-summary`)
  );
}

/** Include every explicit final and the last unmarked reply before each later user steer. */
function finalAssistantItemIds(
  items: readonly ChItem[],
  reasoningPreviewIds: ReadonlySet<string>,
  projected: ReadonlyMap<string, HostItem>,
): string[] {
  const selected = new Set<number>();
  let candidate: number | null = null;
  let blocked = false;
  let segmentHasFinal = false;
  const flush = () => {
    if (!segmentHasFinal && candidate !== null && !blocked) selected.add(candidate);
    candidate = null;
    blocked = false;
    segmentHasFinal = false;
  };
  for (const [index, item] of items.entries()) {
    if (isReasoningTranscriptTwin(item, reasoningPreviewIds)) continue;
    if (item.type === "imageGeneration" && projected.get(item.id)?.type === "imageGeneration") {
      selected.add(index);
      continue;
    }
    if (item.type === "userMessage") {
      flush();
      continue;
    }
    if (item.type === "agentMessage") {
      const text = agentItemText(item);
      if (isFinalAgentPhase(item.phase)) {
        segmentHasFinal = true;
        if (text && typeof item.id === "string") selected.add(index);
      } else if (item.phase === undefined || item.phase === null) {
        if (text) {
          candidate = index;
          blocked = false;
        }
      } else if (candidate !== null) {
        blocked = true;
      }
      continue;
    }
    if (candidate !== null && isSynchronousToolItem(item)) blocked = true;
  }
  flush();
  return [...selected]
    .sort((left, right) => left - right)
    .map((index) => items[index]?.id)
    .filter((id): id is string => typeof id === "string");
}

function itemOf(
  item: ChItem,
  reasoningPreviewIds: ReadonlySet<string>,
  projectImage: (path: string, projectionKey: string) => unknown,
  projectionKey: string,
  projectText: (text: string) => string,
): HostItem | undefined {
  const itemId = item.id;
  switch (item.type) {
    case "plan":
      if (typeof item.text !== "string" || !item.text.trim()) return undefined;
      return { type: "agentMessage", itemId, text: projectText(item.text) };
    case "agentMessage":
      return {
        type: "agentMessage",
        itemId,
        // Web resolves Markdown paths itself; Desktop media escaping is not its wire format.
        text: projectText(String(item.codexhostNativeText ?? item.text ?? "")),
        ...(item.phase === "commentary" || item.phase === "final_answer" || item.phase === "final"
          ? { phase: item.phase }
          : {}),
      };
    case "reasoning":
      return {
        type: "reasoning",
        itemId,
        text: [
          ...(Array.isArray(item.summary) ? item.summary : []),
          ...(Array.isArray(item.content) ? item.content : []),
        ]
          .filter((value) => typeof value === "string")
          // Each summary part is its own Markdown paragraph block.
          .join("\n\n"),
      };
    case "commandExecution":
      // Codex Desktop receives each Host Reasoning Item twice: a `reasoning`
      // preview and a Command Execution transcript twin. Web already renders
      // the complete preview text, so projecting the paired twin as a real
      // command can make a late arrival absorb the final answer into a tool Step.
      // Require the exact preview pair so a Harness command literally named
      // `thinking` remains a genuine command.
      if (isReasoningTranscriptTwin(item, reasoningPreviewIds)) return undefined;
      return {
        type: "commandExecution",
        itemId,
        command: String(item.command ?? ""),
        cwd: String(item.cwd ?? ""),
        output: String(item.aggregatedOutput ?? ""),
        exitCode: typeof item.exitCode === "number" ? item.exitCode : null,
      };
    case "mcpToolCall":
      return {
        type: "toolExecution",
        itemId,
        toolName: String(item.tool ?? ""),
        namespace: String(item.server ?? ""),
        ...(hasBrowserSurface(item) ? { browserUse: true } : {}),
        arguments: item.arguments ?? {},
        output: { content: [{ type: "text", text: withBrowserAccessHint(mcpResultText(item)) }] },
      };
    case "webSearch":
      return {
        type: "toolExecution",
        itemId,
        toolName: "web_search",
        arguments: { query: String(item.query ?? "") },
      };
    case "imageView": {
      // Native ImageView carries only a local path. Prefer a durable attachment
      // so consecutive images share Web's existing assistant-image gallery.
      const path = typeof item.path === "string" ? localImagePath(item.path) : undefined;
      if (path === undefined) return undefined;
      const attachment = projectImage(path, projectionKey);
      if (attachment !== undefined) return { type: "imageView", itemId, attachment };
      return {
        type: "agentMessage",
        itemId,
        text: `![${markdownImageAlt(path)}](${markdownImageDestination(path)})`,
      };
    }
    case "dynamicToolCall":
      return {
        type: "toolExecution",
        itemId,
        toolName: String(item.tool ?? item.name ?? item.type),
        arguments: item.arguments ?? {},
        output: {
          content: [{ type: "text", text: JSON.stringify(item.result ?? item.contentItems ?? {}) }],
        },
      };
    case "fileChange":
      return {
        type: "fileChange",
        itemId,
        changes: hostFileChanges(item.changes, itemTruncation(item)),
      };
    case "collabAgentToolCall":
    case "subAgentActivity": {
      const collab =
        item.type === "subAgentActivity"
          ? normalizeNativeSubAgentSpawn(item)
          : normalizeCollabAgentToolCall(item);
      if (!collab) return undefined;
      const description =
        collab.prompt?.split(/\r?\n/u)[0]?.trim() ||
        (collab.receiverThreadIds.length > 0
          ? `${collab.tool} (${collab.receiverThreadIds.length})`
          : collab.tool);
      return {
        type: "toolExecution",
        itemId,
        toolName: "subagent_collab",
        arguments: {
          description,
          codexhostCollab: collab,
        },
        output: {
          content: [{ type: "text", text: JSON.stringify(collab) }],
        },
      };
    }
    case "contextCompaction":
      return { type: "contextCompaction", itemId };
    default:
      return undefined;
  }
}
function userMessageIdentity(item: ChItem): string {
  return JSON.stringify([item.content, item.clientId ?? null]);
}

function nativeTime(seconds: number | null | undefined): number | undefined {
  return typeof seconds === "number" && Number.isFinite(seconds) && seconds >= 0
    ? seconds * 1000
    : undefined;
}
export function isFinishedTurnStatus(status: string): boolean {
  return status !== "inProgress" && status !== "running";
}
function finished(status: string): boolean {
  return isFinishedTurnStatus(status);
}
function outcome(turn: ChTurn): TurnOutcomeShape {
  if (turn.status === "completed" && turn.codexhostTurnOutcome?.status === "unknown")
    return turn.codexhostTurnOutcome;
  return turn.status === "failed"
    ? {
        status: "failed",
        error: { code: "nativeFailed", message: turn.error?.message ?? "CH turn failed" },
      }
    : turn.status === "interrupted"
      ? { status: "cancelled" }
      : { status: "succeeded" };
}

function isEligibleHandoffTurnEnd(event: WireEvent): boolean {
  if (event.type !== "turn/end") return false;
  const kind = (event.data as { reason?: { kind?: unknown } } | undefined)?.reason?.kind;
  return kind === "completed" || kind === "unknown";
}

export type ChHandoffTurnBoundary =
  { kind: "turn"; lastTurnId: string } | { kind: "deferToHost" } | { kind: "unavailable" };

export interface ChRewindCapabilities {
  readonly fork: boolean;
  readonly rollbackLastTurn: boolean;
}

export interface ChRewindableMessage {
  readonly seq: number;
  readonly turnId: string;
  readonly turnsToDrop: number;
  readonly active: boolean;
  readonly text: string;
  readonly rpcId?: string | undefined;
}

function rewindTextFromContent(content: readonly unknown[]): string {
  const parts = nativeUserInput(content);
  return parts
    .filter((part): part is Extract<NativeUserPart, { type: "text" }> => part.type === "text")
    .map((part) => part.text)
    .join("\n");
}

export type ChItemDeltaEvent = Extract<ClientChannelEvent, { type: "item-delta" }>;

const DEFAULT_DELTA_COALESCE_MS = 16;

interface TurnView {
  readonly turn: number;
  projector: TurnProjector | undefined;
  items: Map<string, HostItem>;
  itemFingerprints: Map<string, string>;
  userMessages: Map<string, string>;
  started: Set<string>;
  completed: Set<string>;
  imageViewPaths: Map<string, string | undefined>;
  imageViewAttachments: Map<string, unknown>;
  pendingTrailingWhitespace: Map<string, string>;
  deltaBlockedItems: Set<string>;
  fileChangeSummary?: WebTurnFileSummary[];
  done: boolean;
}

function itemFingerprint(item: HostItem): string {
  return createHash("sha256").update(JSON.stringify(item)).digest("hex");
}

const SNAPSHOT_OUTPUT_FIELDS: Readonly<Record<string, readonly string[]>> = {
  commandExecution: ["aggregatedOutput"],
  fileChange: ["changes"],
  mcpToolCall: ["result", "error"],
  dynamicToolCall: ["contentItems"],
};

function truncateSnapshotValue(
  value: unknown,
  path: Array<string | number>,
  fields: ClientItemTruncation["fields"],
  itemType: string,
  parentRecord?: Record<string, unknown>,
): unknown {
  if (typeof value === "string") {
    if (value.length <= TOOL_OUTPUT_LIMIT) return value;
    const isFileChangeDiff =
      itemType === "fileChange" &&
      path.length === 3 &&
      path[0] === "changes" &&
      typeof path[1] === "number" &&
      (path[2] === "diff" || path[2] === "unifiedDiff");
    fields.push({
      path,
      originalLength: value.length,
      ...(isFileChangeDiff
        ? { diffStats: measureTruncatedDiffStats(value, parentRecord?.kind) }
        : {}),
    });
    return previewToolText(value);
  }
  if (Array.isArray(value))
    return value.map((entry, index) =>
      truncateSnapshotValue(entry, [...path, index], fields, itemType),
    );
  if (isRecord(value))
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        truncateSnapshotValue(entry, [...path, key], fields, itemType, value),
      ]),
    );
  return value;
}

function itemTruncation(item: ChItem): ClientItemTruncation | undefined {
  const parsed = clientItemTruncationSchema.safeParse(item.codexhostTruncated);
  return parsed.success && parsed.data.fields.length > 0 ? parsed.data : undefined;
}

/** File diffs derived from one Turn's `fileChange` items, including truncation stats. */
export function turnFileDiffs(turn: ChTurn): SummarizableFileDiff[] {
  return turn.items.flatMap((item) =>
    item.type === "fileChange"
      ? hostFileChanges(item.changes, itemTruncation(item)).map(diffTexts)
      : [],
  );
}

/** Project Turn diffs to the wire shape, optionally scoped to one file path. */
export function selectTurnDiffs(
  diffs: readonly SummarizableFileDiff[],
  path?: string,
): WebFileDiff[] {
  const projected = diffs.map(({ path: filePath, oldText, newText }) => ({
    path: filePath,
    oldText,
    newText,
  }));
  return path === undefined ? projected : projected.filter((diff) => diff.path === path);
}

function normalizeSnapshotItem(item: ChItem): {
  item: ChItem;
  truncation: ClientItemTruncation | undefined;
} {
  const keys = SNAPSHOT_OUTPUT_FIELDS[item.type];
  if (!keys || item.status === "inProgress") return { item, truncation: undefined };
  const existing = itemTruncation(item);
  if (existing) return { item, truncation: existing };
  const fields: ClientItemTruncation["fields"] = [];
  const next: ChItem = { ...item };
  for (const key of keys) {
    if (key in next) next[key] = truncateSnapshotValue(next[key], [key], fields, item.type);
  }
  if (!fields.length) return { item, truncation: undefined };
  const truncation = { fields };
  return { item: { ...next, codexhostTruncated: truncation }, truncation };
}

function hostTruncatedToolVersion(item: ChItem): string | undefined {
  const keys = SNAPSHOT_OUTPUT_FIELDS[item.type];
  if (!keys) return undefined;
  const { item: normalized, truncation } = normalizeSnapshotItem(item);
  if (!truncation) return undefined;
  const outputs = Object.fromEntries(
    keys.filter((key) => key in normalized).map((key) => [key, normalized[key]]),
  );
  const digest = createHash("sha256")
    .update(JSON.stringify({ type: item.type, outputs, fields: truncation.fields }))
    .digest("hex");
  return `${HOST_TRUNCATED_VERSION_PREFIX}${digest}`;
}

function compactItemToolOutput(item: ChItem): ChItem {
  switch (item.type) {
    case "commandExecution": {
      if (
        typeof item.aggregatedOutput === "string" &&
        item.aggregatedOutput.length > TOOL_OUTPUT_PREVIEW
      )
        return { ...item, aggregatedOutput: previewToolText(item.aggregatedOutput) };
      return item;
    }
    case "mcpToolCall": {
      let next: ChItem | undefined;
      if (
        isRecord(item.error) &&
        typeof item.error.message === "string" &&
        item.error.message.length > TOOL_OUTPUT_PREVIEW
      ) {
        next = { ...item, error: { ...item.error, message: previewToolText(item.error.message) } };
      }
      if (isRecord(item.result)) {
        const resultText = mcpResultText(item);
        const rawLength = JSON.stringify(item.result).length;
        if (resultText.length > TOOL_OUTPUT_PREVIEW || rawLength > TOOL_OUTPUT_PREVIEW) {
          next = {
            ...(next ?? item),
            result: {
              ...(hasBrowserSurface(item) ? { _meta: { "codex/browserUse": true } } : {}),
              content: [{ type: "text", text: previewToolText(resultText) }],
            },
          };
        }
      }
      return next ?? item;
    }
    case "dynamicToolCall": {
      if (item.result === undefined && item.contentItems === undefined) return item;
      const serialized = JSON.stringify(item.result ?? item.contentItems ?? {});
      if (serialized.length <= TOOL_OUTPUT_PREVIEW) return item;
      const next: ChItem = { ...item, result: previewToolText(serialized) };
      delete next.contentItems;
      return next;
    }
    default:
      return item;
  }
}

function compactTurnToolOutputs(turn: ChTurn): ChTurn {
  let changed = false;
  const items = turn.items.map((item) => {
    const compacted = compactItemToolOutput(item);
    if (compacted !== item) changed = true;
    return compacted;
  });
  return changed ? { ...turn, items } : turn;
}

export interface ChThreadViewOptions {
  /** Only session history with an attachment reader may publish generated results. */
  generatedImages?: boolean;
  /** Compact settled tool output text across memory layers once a Turn finishes. */
  compactToolOutputs?: boolean;
  /** Re-read one native Turn on demand when `session/toolOutput` hits a compacted entry. */
  loadTurn?: (turnId: string) => Promise<ChTurn | undefined>;
  /** Rewrite projected text fields (for example translating peer thread links). */
  projectText?: ((text: string) => string) | undefined;
  /** Micro-batch interval for rapid live `item-delta` bursts after 0 ms first-token flush (defaults to 16 ms). */
  deltaCoalesceMs?: number;
}

/** The journal is a disposable rendering buffer; every authoritative value remains in CH. */
export class ChThreadView {
  readonly log: SessionLog;
  private turns = new Map<string, TurnView>();
  private readonly liveOutput = new Map<string, string>();
  private readonly compactToolOutputs: boolean;
  private readonly generatedImages: boolean;
  private readonly loadTurn: ((turnId: string) => Promise<ChTurn | undefined>) | undefined;
  private readonly projectText: (text: string) => string;
  private readonly hasProjectText: boolean;
  private readonly deltaCoalesceMs: number;
  private lastDeltaFlushAt = -Infinity;
  private deltaFlushTimer: ReturnType<typeof setTimeout> | undefined;
  private readonly pendingDeltas = new Map<
    string,
    {
      turnId: string;
      itemId: string;
      kind: ChItemDeltaEvent["kind"];
      chunks: string[];
      length: number;
    }
  >();
  private finishedInProgressTurn = false;
  private retired = false;
  private rewindCapabilities: ChRewindCapabilities | null | undefined;
  get lastUpdateFinishedInProgressTurn(): boolean {
    return this.finishedInProgressTurn;
  }
  retire(): void {
    this.clearDeltaBatch();
    this.retired = true;
  }
  private clearDeltaBatch(): void {
    if (this.deltaFlushTimer !== undefined) {
      clearTimeout(this.deltaFlushTimer);
      this.deltaFlushTimer = undefined;
    }
    this.pendingDeltas.clear();
  }
  protected ensureCurrent(): void {
    if (this.retired)
      throw new RpcError("host/resync", "Host snapshot was superseded by a new generation");
  }
  constructor(
    readonly thread: ChThread,
    private readonly harnessId: string,
    onProjection: ProjectionListener,
    private turnStart = 0,
    sequenceStart = 0,
    private readonly hasEarlier: () => boolean = () => false,
    protected readonly projectInput: (content: unknown[]) => unknown[] = (content) => content,
    private readonly projectImage: (path: string, projectionKey: string) => unknown = () =>
      undefined,
    options?: ChThreadViewOptions,
  ) {
    this.compactToolOutputs = options?.compactToolOutputs === true;
    this.generatedImages = options?.generatedImages === true;
    this.loadTurn = options?.loadTurn;
    this.hasProjectText = options?.projectText !== undefined;
    this.projectText = options?.projectText ?? ((text) => text);
    this.deltaCoalesceMs = Math.max(0, options?.deltaCoalesceMs ?? DEFAULT_DELTA_COALESCE_MS);
    const published = new Map<string, string>();
    this.log = new SessionLog(
      {
        version: 4,
        id: thread.id,
        createdAt: thread.createdAt * 1000,
        cwd: thread.cwd,
        isSeeded: false,
        agentPreset: "standard",
      },
      {
        readLines: () => [],
        readJson: (_path, fallback) => fallback,
        writeLines: () => {},
        writeJson: () => {},
        appendLine: () => {},
      },
      (id, key, value, seq) => {
        const fingerprint = JSON.stringify(value) ?? "undefined";
        if (published.get(key) === fingerprint) return;
        published.set(key, fingerprint);
        onProjection(id, key, value, seq);
      },
      sequenceStart,
      hasEarlier,
    );
  }

  private turnIdForRenderTurn(renderTurn: number): string | undefined {
    for (const [id, view] of this.turns) if (view.done && view.turn === renderTurn) return id;
    return undefined;
  }

  private projectTurnToolOutput(turn: ChTurn, callId: string, part: number): string | undefined {
    const temp = new ChThreadView(
      { ...this.thread, turns: [] },
      this.harnessId,
      () => {},
      0,
      0,
      () => false,
    );
    temp.update({ ...this.thread, turns: [turn] });
    for (const event of temp.log.events) {
      if (event.type !== "tool/result") continue;
      const data = event.data as {
        message?: {
          source?: { callId?: unknown };
          content?: Array<{ type?: string; text?: unknown }>;
        };
      };
      if (String(data.message?.source?.callId) !== callId) continue;
      const block = data.message?.content?.[part];
      return block?.type === "text" && typeof block.text === "string" ? block.text : undefined;
    }
    return undefined;
  }

  /** Resolve full tool output for a verified reference, reloading the Turn from Host when compacted. */
  async readToolOutput(ref: WebToolOutputReference): Promise<{ text: string }> {
    this.ensureCurrent();
    const loadTurn = this.loadTurn;
    const isHostTruncated = ref.version.startsWith(HOST_TRUNCATED_VERSION_PREFIX);
    return resolveToolOutput(
      this.log,
      ref,
      loadTurn
        ? async (target) => {
            this.ensureCurrent();
            const turnId = this.turnIdForRenderTurn(target.turn);
            if (!turnId) return undefined;
            const fresh = await loadTurn(turnId);
            this.ensureCurrent();
            if (!fresh || fresh.id !== turnId) return undefined;
            if (isHostTruncated) {
              const freshItem = this.displayItems(fresh).find((item) => item.id === target.callId);
              if (!freshItem || hostTruncatedToolVersion(freshItem) !== target.version) {
                return undefined;
              }
            }
            return this.projectTurnToolOutput(fresh, target.callId, target.part);
          }
        : undefined,
      isHostTruncated ? { allowHostTruncatedVersion: true } : undefined,
    );
  }

  /** Resolve a Web turn/end coordinate to its canonical CH Turn, including prepended pages. */
  forkTurnId(atSeq?: number): string | undefined {
    this.ensureCurrent();
    const end =
      atSeq === undefined
        ? this.log.events.findLast((event) => event.type === "turn/end")
        : this.log.events.find((event) => event.seq === atSeq && event.type === "turn/end");
    if (!end) return undefined;
    const turn = (end.data as { turn: number }).turn;
    return this.turnIdForRenderTurn(turn);
  }

  /** Resolve a handoff boundary from the current view; omit lastTurnId when earlier pages may hold an eligible Turn. */
  handoffTurnBoundary(atSeq?: number): ChHandoffTurnBoundary {
    this.ensureCurrent();
    if (atSeq !== undefined) {
      const lastTurnId = this.forkTurnId(atSeq);
      return lastTurnId ? { kind: "turn", lastTurnId } : { kind: "unavailable" };
    }
    for (let index = this.log.events.length - 1; index >= 0; index -= 1) {
      const event = this.log.events[index];
      if (!event || !isEligibleHandoffTurnEnd(event)) continue;
      const lastTurnId = this.turnIdForRenderTurn((event.data as { turn: number }).turn);
      if (lastTurnId) return { kind: "turn", lastTurnId };
    }
    return this.hasEarlier() ? { kind: "deferToHost" } : { kind: "unavailable" };
  }

  /** Exact user/message coordinate of the settled native tail, never a Web Turn number. */
  editableMessage(): { seq: number; turnId: string; input: unknown[] } | undefined {
    this.ensureCurrent();
    const turn = this.thread.turns.at(-1);
    if (
      this.thread.historyMode !== "paginated" ||
      !turn ||
      !finished(turn.status) ||
      this.thread.status.type === "active"
    )
      return;
    const messages = turn.items.filter((item) => item.type === "userMessage");
    if (messages.length !== 1 || !Array.isArray(messages[0]?.content)) return;
    const view = this.turns.get(turn.id);
    if (!view?.done) return;
    let currentTurn: number | undefined;
    for (const event of this.log.events) {
      if (event.type === "turn/start") currentTurn = (event.data as { turn: number }).turn;
      if (currentTurn === view.turn && event.type === "user/message")
        return { seq: event.seq, turnId: turn.id, input: messages[0].content };
    }
  }

  /** Remember Host rewind capabilities and refresh the `messageRewind` projection immediately. */
  setRewindCapabilities(capabilities: ChRewindCapabilities | null): void {
    this.ensureCurrent();
    this.rewindCapabilities = capabilities;
    this.publishMessageRewind();
  }

  /** All displayed opening user messages eligible for in-place rewind on this Thread. */
  rewindableMessages(capabilities: ChRewindCapabilities): ChRewindableMessage[] {
    this.ensureCurrent();
    if (
      this.thread.historyMode !== "paginated" ||
      this.thread.parentThreadId ||
      this.thread.canAcceptDirectInput === false ||
      this.thread.archived
    )
      return [];
    if (!capabilities.rollbackLastTurn && !capabilities.fork) return [];
    const firstUserSeqByRenderTurn = new Map<number, number>();
    let currentRenderTurn: number | undefined;
    for (const event of this.log.events) {
      if (event.type === "turn/start") {
        currentRenderTurn = (event.data as { turn: number }).turn;
        continue;
      }
      if (
        currentRenderTurn !== undefined &&
        event.type === "user/message" &&
        !firstUserSeqByRenderTurn.has(currentRenderTurn)
      ) {
        firstUserSeqByRenderTurn.set(currentRenderTurn, event.seq);
      }
    }
    const turns = this.thread.turns;
    const total = turns.length;
    const threadActive =
      this.thread.status.type === "active" || turns.some((item) => !finished(item.status));
    const targets: ChRewindableMessage[] = [];
    for (let index = 0; index < total; index += 1) {
      const turn = turns[index]!;
      const turnsToDrop = total - index;
      const supported =
        turnsToDrop === 1 ? capabilities.rollbackLastTurn || capabilities.fork : capabilities.fork;
      if (!supported) continue;
      const items = this.displayItems(turn);
      const opening = items[0]?.type === "userMessage" ? items[0] : undefined;
      if (!opening || !Array.isArray(opening.content)) continue;
      const view = this.turns.get(turn.id);
      if (!view) continue;
      const seq = firstUserSeqByRenderTurn.get(view.turn);
      if (seq === undefined) continue;
      const text = rewindTextFromContent(opening.content);
      const rpcId = typeof opening.clientId === "string" ? opening.clientId : undefined;
      targets.push({
        seq,
        turnId: turn.id,
        turnsToDrop,
        active: threadActive,
        text,
        ...(rpcId ? { rpcId } : {}),
      });
    }
    return targets;
  }

  /** Resolve one displayed opening user message coordinate for in-place rewind. */
  rewindTargetBySeq(
    seq: number,
    capabilities: ChRewindCapabilities,
  ): ChRewindableMessage | undefined {
    return this.rewindableMessages(capabilities).find((target) => target.seq === seq);
  }

  private publishMessageRewind(): void {
    if (this.rewindCapabilities === undefined) return;
    const targets =
      this.rewindCapabilities === null
        ? []
        : this.rewindableMessages(this.rewindCapabilities).map(({ seq, turnsToDrop, active }) => ({
            seq,
            turnsToDrop,
            active,
          }));
    this.log.setProjection("messageRewind", { targets });
  }

  /** Older native pages are projected separately, without changing the visible tail. */
  prepend(turns: ChTurn[]): void {
    this.ensureCurrent();
    if (!turns.length) return;
    if (turns.some((turn) => this.turns.has(turn.id) || !finished(turn.status)))
      throw new Error("Older CH history overlaps the loaded window or contains an active Turn");
    const start = this.turnStart - turns.length;
    if (start < 0) throw new Error("History rendering Turn range exhausted");
    const page = new ChThreadView(
      { ...this.thread, turns: [] },
      this.harnessId,
      () => {},
      start,
      0,
      () => false,
      this.projectInput,
      this.projectImage,
      { projectText: this.projectText, generatedImages: this.generatedImages },
    );
    page.update({ ...this.thread, turns });
    this.log.prepend(page.log.events);
    for (const [id, view] of page.turns) this.turns.set(id, view);
    this.turnStart = start;
    const storedTurns = this.compactToolOutputs
      ? turns.map((turn) => compactTurnToolOutputs(turn))
      : turns;
    this.thread.turns = [...storedTurns, ...this.thread.turns];
    if (this.compactToolOutputs) compactLogToolOutputs(this.log);
    this.publishMessageTimes();
    this.publishFileChanges();
    this.publishMessageRewind();
  }

  /**
   * Append an offset-checked Host `item-delta` directly in O(1) without reading a full snapshot.
   * Flushes the first token immediately (0 ms) and micro-batches rapid bursts within `deltaCoalesceMs`
   * (16 ms). Returns `false` on any offset mismatch or missing Turn/Item so the caller reconciles
   * via `/v1/snapshot`.
   */
  applyItemDelta(event: ChItemDeltaEvent): boolean {
    if (this.retired) return false;
    const view = this.turns.get(event.turnId);
    if (!view || view.done || !view.projector) {
      this.flushPendingDeltas();
      return false;
    }
    if (!view.started.has(event.itemId) || view.completed.has(event.itemId)) {
      this.flushPendingDeltas();
      return false;
    }
    const existing = view.items.get(event.itemId);
    if (!existing) {
      this.flushPendingDeltas();
      return false;
    }
    if (event.kind === "text") {
      if (
        existing.type !== "agentMessage" ||
        this.hasProjectText ||
        view.deltaBlockedItems.has(event.itemId)
      ) {
        this.flushPendingDeltas();
        return false;
      }
      // Reconcile possible native directives from a snapshot before publishing any prefix.
      const startsCommentary = existing.phase === "commentary" && event.offset === 0;
      const mayHaveHeartbeat = existing.phase == null || existing.phase === "final_answer";
      if (
        this.harnessId === "codex" &&
        ((startsCommentary && event.delta.startsWith(":")) ||
          (mayHaveHeartbeat && event.delta.includes("<")))
      ) {
        this.flushPendingDeltas();
        return false;
      }
    } else if (event.kind === "reasoning") {
      if (existing.type !== "reasoning") {
        this.flushPendingDeltas();
        return false;
      }
    } else if (event.kind === "command") {
      if (existing.type !== "commandExecution") {
        this.flushPendingDeltas();
        return false;
      }
    } else {
      this.flushPendingDeltas();
      return false;
    }
    const key = `${event.turnId}\0${event.itemId}`;
    const pending = this.pendingDeltas.get(key);
    if (pending && pending.kind !== event.kind) {
      this.flushPendingDeltas();
      return false;
    }
    const baseLength =
      event.kind === "command"
        ? existing.type === "commandExecution"
          ? (existing.output ?? "").length
          : -1
        : existing.type === "agentMessage" || existing.type === "reasoning"
          ? existing.text.length + (view.pendingTrailingWhitespace.get(event.itemId)?.length ?? 0)
          : -1;
    const localLength = baseLength + (pending?.length ?? 0);
    if (localLength !== event.offset) {
      this.flushPendingDeltas();
      return false;
    }
    if (event.delta === "") return true;
    if (pending) {
      pending.chunks.push(event.delta);
      pending.length += event.delta.length;
    } else {
      this.pendingDeltas.set(key, {
        turnId: event.turnId,
        itemId: event.itemId,
        kind: event.kind,
        chunks: [event.delta],
        length: event.delta.length,
      });
    }
    const now = Date.now();
    const elapsed = now - this.lastDeltaFlushAt;
    if (this.deltaFlushTimer === undefined) {
      if (this.deltaCoalesceMs <= 0 || elapsed >= this.deltaCoalesceMs) {
        this.flushPendingDeltas(now);
      } else {
        const delay = Math.max(1, this.deltaCoalesceMs - elapsed);
        this.deltaFlushTimer = setTimeout(() => {
          this.deltaFlushTimer = undefined;
          this.flushPendingDeltas();
        }, delay);
        this.deltaFlushTimer.unref();
      }
    }
    return true;
  }

  flushPendingDeltas(now = Date.now()): void {
    if (this.deltaFlushTimer !== undefined) {
      clearTimeout(this.deltaFlushTimer);
      this.deltaFlushTimer = undefined;
    }
    if (this.pendingDeltas.size === 0 || this.retired) {
      this.pendingDeltas.clear();
      return;
    }
    let commandUpdated = false;
    for (const { turnId, itemId, kind, chunks } of this.pendingDeltas.values()) {
      const delta = chunks.length === 1 ? chunks[0]! : chunks.join("");
      if (!delta) continue;
      const view = this.turns.get(turnId);
      const projector = view?.projector;
      const existing = view?.items.get(itemId);
      if (!view || view.done || !projector || !existing || view.completed.has(itemId)) continue;
      if (kind === "text" && existing.type === "agentMessage") {
        if (
          this.harnessId === "codex" &&
          (existing.phase == null || existing.phase === "final_answer")
        ) {
          const combined = (view.pendingTrailingWhitespace.get(itemId) ?? "") + delta;
          const trimmed = combined.trimEnd();
          const trailing = combined.slice(trimmed.length);
          if (trailing) view.pendingTrailingWhitespace.set(itemId, trailing);
          else view.pendingTrailingWhitespace.delete(itemId);
          if (trimmed) {
            existing.text += trimmed;
            projector.itemUpdated(itemId, { type: "text.append", text: trimmed });
          }
        } else {
          existing.text += delta;
          projector.itemUpdated(itemId, { type: "text.append", text: delta });
        }
      } else if (kind === "reasoning" && existing.type === "reasoning") {
        existing.text += delta;
        projector.itemUpdated(itemId, { type: "text.append", text: delta });
      } else if (kind === "command" && existing.type === "commandExecution") {
        existing.output = (existing.output ?? "") + delta;
        projector.itemUpdated(itemId, { type: "output.append", text: delta });
        commandUpdated = true;
      }
    }
    this.pendingDeltas.clear();
    this.lastDeltaFlushAt = now;
    if (commandUpdated) {
      this.log.setProjection("codexhostToolOutput", Object.fromEntries(this.liveOutput));
    }
  }

  /** Match explicit local Markdown destinations in the loaded native assistant history. */
  markdownImageCwd(path: string): string | undefined {
    const forward = path.replaceAll("\\", "/");
    const spellings = new Set([
      forward,
      forward.replaceAll("/", "\\"),
      markdownImageDestination(forward),
    ]);
    const destinations = Array.from(spellings).flatMap((file) => [`](<${file}>)`, `](${file})`]);
    const referenced = this.thread.turns.findLast((turn) =>
      turn.items.some((item) => {
        if (item.type !== "agentMessage") return false;
        const text = agentItemText(item);
        return destinations.some((destination) => text.includes(destination));
      }),
    );
    return referenced ? this.thread.cwd : undefined;
  }

  update(thread: ChThread, activeTurnId?: string | null): void {
    this.ensureCurrent();
    this.flushPendingDeltas();
    this.finishedInProgressTurn = false;
    const existingTurns = new Map(this.thread.turns.map((turn) => [turn.id, turn]));
    const projectionsByTurn = new Map<string, ReadonlyMap<string, HostItem | undefined>>();
    // The journal is append-only. Same-Turn input can append in place; input
    // replacement or insertion before displayed output needs a fresh history view.
    for (const turn of thread.turns) {
      const view = this.turns.get(turn.id);
      if (!view) continue;
      const previousTurn = existingTurns.get(turn.id);
      if (view.done && turn === previousTurn) continue;
      const items = this.displayItems(turn);
      const ids = new Set(items.map((item) => item.id));
      const users = items.filter((item) => item.type === "userMessage");
      const published = [...view.started];
      const lastUser = published.findLastIndex((id) => view.userMessages.has(id));
      const reasoningPreviewIds = new Set(
        items.filter((item) => item.type === "reasoning").map((item) => item.id),
      );
      for (const item of items) {
        if (item.type !== "imageView" || !view.imageViewPaths.has(item.id)) continue;
        const path = typeof item.path === "string" ? localImagePath(item.path) : undefined;
        if (view.imageViewPaths.get(item.id) !== path)
          throw new RpcError("host/items-replaced", "CH replaced already projected Items.");
      }
      const projections = new Map(
        items.map((item) => [item.id, this.projectItem(turn.id, item, view, reasoningPreviewIds)]),
      );
      // A settled Turn drops its live items. Rebuild its journal if a displayed
      // generation disappears or no longer supplies a readable result.
      if (
        view.done &&
        this.generatedImages &&
        previousTurn?.items.some(
          (item) =>
            item.type === "imageGeneration" &&
            view.completed.has(item.id) &&
            projections.get(item.id)?.type !== "imageGeneration",
        )
      )
        throw new RpcError("host/items-replaced", "CH replaced already projected Items.");
      projectionsByTurn.set(turn.id, projections);
      const retained = items.filter((item) => {
        const projected = projections.get(item.id);
        return (
          view.started.has(item.id) ||
          (projected && (projected.type !== "fileChange" || hasFileChangePath(projected)))
        );
      });
      const firstNewUser = items.findIndex(
        (item) => item.type === "userMessage" && !view.userMessages.has(item.id),
      );
      if (
        (!view.done && [...view.items.keys()].some((id) => !ids.has(id))) ||
        published.slice(0, lastUser + 1).some((id, index) => retained[index]?.id !== id) ||
        [...view.userMessages].some(([id, identity], index) => {
          const user = users[index];
          return !user || user.id !== id || userMessageIdentity(user) !== identity;
        }) ||
        (view.done &&
          (users.length !== view.userMessages.size ||
            items.some((item) => {
              const projected = projections.get(item.id);
              const comparable = projected
                ? this.comparableItemFingerprint(turn.id, item, view, reasoningPreviewIds)
                : undefined;
              return (
                comparable !== undefined &&
                (comparable !== view.itemFingerprints.get(item.id) ||
                  (typeof item.status === "string" &&
                    ["completed", "failed", "declined", "interrupted"].includes(item.status) &&
                    !view.completed.has(item.id)))
              );
            }))) ||
        (firstNewUser !== -1 &&
          items.slice(firstNewUser + 1).some((item) => view.started.has(item.id)))
      )
        throw new RpcError("host/items-replaced", "CH replaced already projected Items.");
    }
    Object.assign(this.thread, thread);
    this.log.setProjection(WEB_THREAD_PROGRESS_PROJECTION, this.thread.codexhostProgress ?? null);
    this.log.setProjection("title", threadListTitle(thread));
    this.log.setProjection("codexhostImportSource", thread.codexhostImportSource ?? null);
    this.log.setProjection("sessionListMetadata", {
      blank: thread.turns.length === 0,
      lastPromptAt: threadRecencyMs(thread),
    });
    let newlyCompleted: Set<string>;
    try {
      newlyCompleted = this.projectTurns(thread, projectionsByTurn);
    } finally {
      this.log.clock = undefined;
    }
    if (this.compactToolOutputs && newlyCompleted.size > 0) {
      this.thread.turns = this.thread.turns.map((turn) =>
        newlyCompleted.has(turn.id) ? compactTurnToolOutputs(turn) : turn,
      );
      compactLogToolOutputs(this.log);
    }
    this.log.setProjection(
      WEB_ACTIVE_TURN_PROJECTION,
      activeTurnId !== undefined
        ? activeTurnId
        : thread.status.type === "active"
          ? (thread.turns.findLast((turn) => !finished(turn.status))?.id ?? null)
          : null,
    );
    this.log.setProjection("codexhostToolOutput", Object.fromEntries(this.liveOutput));
    this.publishMessageTimes();
    this.publishFileChanges();
    this.publishMessageRewind();
  }

  private comparableItemFingerprint(
    turnId: string,
    item: ChItem,
    view: TurnView,
    reasoningPreviewIds: ReadonlySet<string>,
  ): string | undefined {
    const compacted = compactItemToolOutput(normalizeSnapshotItem(item).item);
    const projected = this.projectItem(turnId, compacted, view, reasoningPreviewIds);
    return projected ? itemFingerprint(projected) : undefined;
  }

  private applyHostTruncatedPreviews(items: readonly ChItem[], renderTurn: number): void {
    const truncatedByCallId = new Map<
      string,
      { item: ChItem; truncation: ClientItemTruncation; version: string }
    >();
    for (const item of items) {
      if (
        item.type !== "commandExecution" &&
        item.type !== "mcpToolCall" &&
        item.type !== "dynamicToolCall"
      )
        continue;
      const truncation = itemTruncation(item);
      const version = truncation ? hostTruncatedToolVersion(item) : undefined;
      if (truncation && version) truncatedByCallId.set(item.id, { item, truncation, version });
    }
    if (truncatedByCallId.size === 0) return;
    for (let index = this.log.events.length - 1; index >= 0; index -= 1) {
      const event = this.log.events[index];
      if (!event) continue;
      if (event.type === "turn/start" && (event.data as { turn?: number }).turn === renderTurn)
        break;
      if (event.type !== "tool/result") continue;
      const data = event.data as {
        turn?: number;
        message?: {
          source?: { callId?: unknown };
          content?: Array<{ type: string; text?: string }>;
        };
        meta?: unknown;
      };
      if (data.turn !== renderTurn || !data.message?.content) continue;
      const callId = String(data.message.source?.callId ?? "");
      const match = truncatedByCallId.get(callId);
      if (!match || webToolOutputPreviews(data.meta).length > 0) continue;
      const firstBlock = data.message.content[0];
      if (!firstBlock || firstBlock.type !== "text") continue;
      const rawPreview =
        match.item.type === "commandExecution"
          ? String(match.item.aggregatedOutput ?? "")
          : (firstBlock.text ?? "");
      const preview = previewToolText(rawPreview);
      const originalChars = Math.min(
        MAX_TOOL_TEXT,
        match.truncation.fields.reduce((sum, field) => sum + field.originalLength, 0),
      );
      const previews: WebToolOutputPreview[] = [
        {
          reference: {
            sessionId: this.log.header.id,
            epoch: this.log.epoch,
            turn: renderTurn,
            seq: event.seq,
            callId,
            part: 0,
            version: match.version,
          },
          length: originalChars,
          bytes: Math.max(Buffer.byteLength(preview, "utf8"), originalChars),
        },
      ];
      const meta = isRecord(data.meta) ? data.meta : {};
      const content = [{ ...firstBlock, text: preview }, ...data.message.content.slice(1)];
      this.log.events[index] = {
        ...event,
        data: {
          ...data,
          message: { ...data.message, content },
          meta: { ...meta, codexhostOutput: previews },
        },
      };
    }
  }

  private projectItem(
    turnId: string,
    item: ChItem,
    view: TurnView,
    reasoningPreviewIds: ReadonlySet<string>,
  ): HostItem | undefined {
    if (item.type === "imageGeneration" && this.generatedImages) {
      const attachment = projectGeneratedImage(this.thread.id, turnId, item);
      const result = attachment && {
        type: "imageGeneration" as const,
        itemId: item.id,
        attachment,
      };
      const previous = view.items.get(item.id);
      if (previous && (!result || itemFingerprint(previous) !== itemFingerprint(result)))
        throw new RpcError("host/items-replaced", "CH replaced already projected Items.");
      return result;
    }
    return itemOf(
      item,
      reasoningPreviewIds,
      (path, projectionKey) => {
        if (item.type === "imageView" && view.imageViewPaths.has(item.id)) {
          if (view.imageViewAttachments.has(item.id)) return view.imageViewAttachments.get(item.id);
          const previous = view.items.get(item.id);
          return previous?.type === "imageView" ? previous.attachment : undefined;
        }
        return this.projectImage(path, projectionKey);
      },
      imageViewProjectionKey(turnId, item.id),
      this.projectText,
    );
  }

  private displayItems(turn: ChTurn): ChItem[] {
    const items = conversationItems(turn);
    if (this.harnessId !== "codex") return items;
    const visible = externalImportHistoryItems(turn, items).filter(
      (item) => !isNativeResumeMessage(item),
    );
    return visible.map((item, index) => {
      if (item.type !== "agentMessage") return item;
      const original = String(item.codexhostNativeText ?? item.text ?? "");
      let text: string;
      if (item.phase === "commentary") {
        // Native messages can lack a status. A following item also closes the commentary.
        const settled =
          finished(turn.status) ||
          index < visible.length - 1 ||
          (typeof item.status === "string" && finished(item.status));
        text = nativeBrowserCommentary(original, settled);
      } else if (item.phase == null || item.phase === "final_answer") {
        text = nativeHeartbeatText(original, finished(turn.status));
      } else return item;
      return text === original ? item : { ...item, text, codexhostNativeText: text };
    });
  }

  private publishMessageTimes(): void {
    // Journal replay clocks may be synthetic; message labels require native boundaries.
    this.log.setProjection(
      "codexhostTurnTimes",
      Object.fromEntries(
        this.thread.turns.flatMap((turn) => {
          const view = this.turns.get(turn.id);
          if (!view) return [];
          const start = nativeTime(turn.startedAt);
          const end = nativeTime(turn.completedAt);
          return [
            [
              view.turn,
              {
                start: start ?? null,
                end: end !== undefined && (start === undefined || end >= start) ? end : null,
              },
            ],
          ];
        }),
      ),
    );
  }

  /** Resolve only this view's displayed Turn coordinate; never a different Session's Turn. */
  turnDiffs(turn: number, path?: string): WebFileDiff[] {
    this.ensureCurrent();
    const native = this.thread.turns.find((item) => this.turns.get(item.id)?.turn === turn);
    if (!native) throw new RpcError("session/diff-not-found", "This Turn is not loaded.");
    return selectTurnDiffs(turnFileDiffs(native), path);
  }

  async turnDiffsAsync(turn: number, path?: string): Promise<WebFileDiff[]> {
    this.ensureCurrent();
    const native = this.thread.turns.find((item) => this.turns.get(item.id)?.turn === turn);
    if (!native) throw new RpcError("session/diff-not-found", "This Turn is not loaded.");
    const hasTruncatedFileChange = native.items.some(
      (item) => item.type === "fileChange" && itemTruncation(item) !== undefined,
    );
    if (hasTruncatedFileChange && this.loadTurn) {
      const fresh = await this.loadTurn(native.id);
      this.ensureCurrent();
      if (fresh && fresh.id === native.id) return selectTurnDiffs(turnFileDiffs(fresh), path);
    }
    return selectTurnDiffs(turnFileDiffs(native), path);
  }

  private fileDiffs(turn: ChTurn): SummarizableFileDiff[] {
    return turnFileDiffs(turn);
  }

  private publishFileChanges(): void {
    const previous = this.log.projections.codexhostTurnChanges as
      Record<number, WebTurnFileSummary[]> | undefined;
    this.log.setProjection(
      "codexhostTurnChanges",
      Object.fromEntries(
        this.thread.turns.flatMap((turn) => {
          const view = this.turns.get(turn.id);
          if (!view) return [];
          if (view.done && view.fileChangeSummary !== undefined) {
            return [[view.turn, view.fileChangeSummary]];
          }
          const summary = summarizeTurnDiffs(this.fileDiffs(turn), previous?.[view.turn]);
          if (view.done) view.fileChangeSummary = summary;
          return [[view.turn, summary]];
        }),
      ),
    );
  }

  private syncCodexRawTrailingWhitespace(turn: ChTurn, view: TurnView): void {
    for (const item of conversationItems(turn)) {
      if (item.type !== "agentMessage" || (item.phase != null && item.phase !== "final_answer"))
        continue;
      const original = String(item.codexhostNativeText ?? item.text ?? "");
      const projected = nativeHeartbeatText(original, false);
      if (projected === original) {
        view.pendingTrailingWhitespace.delete(item.id);
        view.deltaBlockedItems.delete(item.id);
      } else if (original.startsWith(projected)) {
        const withheld = original.slice(projected.length);
        if (!withheld.includes("<") && withheld.trim() === "") {
          view.pendingTrailingWhitespace.set(item.id, withheld);
          view.deltaBlockedItems.delete(item.id);
        } else {
          view.pendingTrailingWhitespace.delete(item.id);
          view.deltaBlockedItems.add(item.id);
        }
      } else {
        view.pendingTrailingWhitespace.delete(item.id);
        view.deltaBlockedItems.add(item.id);
      }
    }
  }

  private projectTurns(
    thread: ChThread,
    projections?: ReadonlyMap<string, ReadonlyMap<string, HostItem | undefined>>,
  ): Set<string> {
    const newlyCompleted = new Set<string>();
    let previousEnd = thread.createdAt * 1000;
    for (const turn of thread.turns) {
      const items = this.displayItems(turn);
      let view = this.turns.get(turn.id);
      const hadOpenView = view !== undefined && !view.done;
      const complete = finished(turn.status);
      const start = nativeTime(turn.startedAt) ?? (complete ? previousEnd : Date.now());
      const end = Math.max(
        start,
        nativeTime(turn.completedAt) ?? (view && !view.done ? Date.now() : start),
      );
      previousEnd = end;
      // Untimed history stays anchored to known history, never to the time it was loaded.
      this.log.clock = complete && view ? () => end : () => start;
      if (!view) {
        const projector = new TurnProjector(this.log, {
          live: !complete,
          turn: this.turnStart + this.turns.size + 1,
          cwd: thread.cwd,
          model: { provider: this.harnessId, model: "harness" },
          onToolOutput: (id, output) => {
            if (output === undefined) this.liveOutput.delete(id);
            else this.liveOutput.set(id, output.slice(-8000));
          },
        });
        const opening = items[0]?.type === "userMessage" ? items[0] : undefined;
        if (opening) {
          projector.begin(
            this.projectInput(Array.isArray(opening.content) ? opening.content : []),
            typeof opening.clientId === "string" ? opening.clientId : undefined,
          );
        } else projector.beginAutonomous([]);
        view = {
          turn: projector.turn,
          projector,
          items: new Map(),
          itemFingerprints: new Map(),
          userMessages: new Map(opening ? [[opening.id, userMessageIdentity(opening)]] : []),
          started: new Set(opening ? [opening.id] : []),
          completed: new Set(),
          imageViewPaths: new Map(),
          imageViewAttachments: new Map(),
          pendingTrailingWhitespace: new Map(),
          deltaBlockedItems: new Set(),
          done: false,
        };
        this.turns.set(turn.id, view);
      }
      if (!complete) this.log.clock = undefined;
      const projector = view.projector;
      if (view.done || !projector) continue;
      if (this.harnessId === "codex" && !complete) {
        this.syncCodexRawTrailingWhitespace(turn, view);
      }
      const reasoningPreviewIds = new Set(
        items.filter((item) => item.type === "reasoning").map((item) => item.id),
      );
      for (const item of items) {
        if (item.type === "userMessage") {
          if (!view.userMessages.has(item.id)) {
            projector.steer(
              this.projectInput(Array.isArray(item.content) ? item.content : []),
              typeof item.clientId === "string" ? item.clientId : undefined,
            );
            view.userMessages.set(item.id, userMessageIdentity(item));
            view.started.add(item.id);
          }
          continue;
        }
        const imagePath =
          item.type === "imageView" && typeof item.path === "string"
            ? localImagePath(item.path)
            : undefined;
        if (
          item.type === "imageView" &&
          view.imageViewPaths.has(item.id) &&
          view.imageViewPaths.get(item.id) !== imagePath
        )
          throw new RpcError("host/items-replaced", "CH replaced already projected Items.");
        const cached = projections?.get(turn.id);
        const projected = cached?.has(item.id)
          ? cached.get(item.id)
          : this.projectItem(turn.id, item, view, reasoningPreviewIds);
        if (item.type === "imageView") view.imageViewPaths.set(item.id, imagePath);
        if (!projected) continue;
        if (view.completed.has(item.id)) continue;
        const old = view.items.get(item.id);
        if (!view.started.has(item.id)) {
          view.items.set(item.id, projected);
          // DSH diff cards read the first tool/call arguments. Start only once a
          // path exists so an empty CH fileChange does not freeze file_path: "".
          if (projected.type === "fileChange" && !hasFileChangePath(projected)) continue;
          projector.itemStarted(projected);
          if (projected.type === "commandExecution" && projected.output)
            projector.itemUpdated(item.id, { type: "output.append", text: projected.output });
          view.started.add(item.id);
        } else if (
          (projected.type === "agentMessage" || projected.type === "reasoning") &&
          old !== undefined &&
          (old.type === "agentMessage" || old.type === "reasoning") &&
          projected.text.startsWith(old.text)
        ) {
          const text = projected.text.slice(old.text.length);
          if (text) projector.itemUpdated(item.id, { type: "text.append", text });
        } else if (
          (projected.type === "agentMessage" || projected.type === "reasoning") &&
          old !== undefined &&
          (old.type === "agentMessage" || old.type === "reasoning")
        ) {
          throw new RpcError(
            "host/history-changed",
            "CH changed already displayed text. Reload this page to reopen its current history.",
          );
        } else if (
          projected.type === "commandExecution" &&
          old !== undefined &&
          old.type === "commandExecution"
        ) {
          const output = projected.output ?? "";
          if (output.startsWith(old.output ?? "")) {
            const text = output.slice((old.output ?? "").length);
            if (text) projector.itemUpdated(item.id, { type: "output.append", text });
          } else
            projector.itemUpdated(item.id, {
              type: "output.replace",
              output: { content: [{ type: "text", text: output }] },
            });
        } else if (
          projected.type === "fileChange" &&
          old?.type === "fileChange" &&
          JSON.stringify(old.changes) !== JSON.stringify(projected.changes)
        ) {
          projector.itemUpdated(item.id, {
            type: "fileChanges.replace",
            changes: projected.changes,
          });
        }
        view.items.set(item.id, projected);
        // CH publishes these display Items only once they have succeeded; they carry no status.
        const itemOutcome: HostItemOutcome | undefined =
          item.status === "completed" ||
          item.type === "webSearch" ||
          item.type === "imageView" ||
          item.type === "subAgentActivity"
            ? { status: "succeeded" }
            : item.status === "failed"
              ? {
                  status: "failed",
                  error: {
                    code: "nativeFailed",
                    message:
                      isRecord(item.error) && typeof item.error.message === "string"
                        ? item.error.message
                        : "Native tool execution failed",
                  },
                }
              : item.status === "declined" || item.status === "interrupted"
                ? {
                    status: "cancelled",
                    ...(isRecord(item.error) && typeof item.error.message === "string"
                      ? { reason: item.error.message }
                      : {}),
                  }
                : undefined;
        // Older Hosts only expose a mutable Turn summary, not individual calls.
        // Keep that one row open until the Turn closes; never invent extra calls.
        const legacySummary =
          projected.type === "fileChange" && turn.codexhostFileOperations === undefined;
        if (itemOutcome && (!legacySummary || complete)) {
          if (!view.started.has(item.id)) {
            projector.itemStarted(projected);
            view.started.add(item.id);
          }
          projector.itemCompleted(projected, itemOutcome);
          view.completed.add(item.id);
        }
      }
      if (complete) {
        this.log.clock = () => end;
        for (const item of view.items.values())
          if (!view.completed.has(item.itemId))
            projector.itemCompleted(item, { status: "succeeded" });
        // Use the phase supplied by the Host or recovered for converted history.
        const answer = items.findLast(
          (item) => item.type === "agentMessage" && item.phase === "final_answer",
        );
        const finalItemIds = finalAssistantItemIds(items, reasoningPreviewIds, view.items);
        if (finalItemIds.length > 0)
          projector.finish(outcome(turn), finalItemIds.at(-1)!, finalItemIds);
        else projector.finish(outcome(turn), answer?.id ?? null);
        this.applyHostTruncatedPreviews(items, view.turn);
        view.done = true;
        newlyCompleted.add(turn.id);
        if (hadOpenView) this.finishedInProgressTurn = true;
        view.pendingTrailingWhitespace.clear();
        view.deltaBlockedItems.clear();
        for (const [itemId, item] of view.items) {
          if (item.type === "imageView") view.imageViewAttachments.set(itemId, item.attachment);
        }
        for (const rawItem of items) {
          if (rawItem.type === "userMessage") continue;
          const comparable = this.comparableItemFingerprint(
            turn.id,
            rawItem,
            view,
            reasoningPreviewIds,
          );
          if (comparable !== undefined) view.itemFingerprints.set(rawItem.id, comparable);
        }
        view.items.clear();
        view.projector = undefined;
      }
    }
    return newlyCompleted;
  }
}
