/**
 * Interactive Side Chat creation, prompt composition, context summary fallback,
 * turn submission, and interruption helpers for `RelatedThreadsService`.
 */
import {
  encodeHarnessPluginRoute,
  harnessModelRefFromKey,
  harnessPermissionModeIdSchema,
  harnessPluginRouteSchema,
  harnessThinkingOptionIdSchema,
  officialCodexModelSelection,
  type HarnessModelRef,
  type HarnessPermissionModeId,
  type RelatedSideChatContextMode,
  type RelatedSideChatQuote,
  type ThreadOwnership,
} from "@codexhost/shared-contracts";
import type { ChHostClient } from "./ch-host-client.ts";
import type { ChItem, ChThread, ChTurn } from "./ch-thread-view.ts";
import type { RelatedSideChatImage } from "@codexhost/shared-contracts";
import { isRecord, nonEmptyString } from "./collab-tool-normalize.ts";
import { readSafeRelatedHistoryPage } from "./related-threads-history.ts";
import { RpcError } from "./transport.ts";
import type { WebImages } from "./web-images.ts";

const SIDE_CHAT_PERMISSION_INHERIT_TIMEOUT_MS = 2_000;
const MAX_SUMMARY_TURNS = 10;
const MAX_SUMMARY_CHARS = 16_000;
const MAX_TURN_SNIPPET_CHARS = 2_400;
const USER_TRUNCATED_MARKER = "\n[...truncated]";
const ASSISTANT_TRUNCATED_MARKER = "[...earlier output truncated]\n";

export const SIDE_CHAT_BOUNDARY_NOTE =
  "You are replying in a private Side Chat attached to the main conversation. " +
  "You may read the main conversation context, but your answers stay isolated here and do not modify or write back to the main thread.";

export interface SideChatCreateExecutionResult {
  readonly childId: string;
  readonly contextMode: RelatedSideChatContextMode;
  readonly fallbackNotice?: string;
}

function hostErrorCode(error: unknown): number | undefined {
  if (error instanceof RpcError && isRecord(error.details)) {
    return typeof error.details.hostCode === "number" ? error.details.hostCode : undefined;
  }
  return undefined;
}

function isForkUnsupportedFallbackError(error: unknown): boolean {
  const code = hostErrorCode(error);
  if (code === -32076 || code === -32080) return true;
  if (code === -32072 && error instanceof Error) {
    return /busy|active operation|active turn/iu.test(error.message);
  }
  if (code === -32602 && error instanceof Error) {
    return /paginated|fork/iu.test(error.message);
  }
  if (error instanceof Error) {
    return /does not support fork|paginated parent|checkpoint is unavailable/iu.test(error.message);
  }
  return false;
}

function parseOptionalModelRef(raw: string | undefined): HarnessModelRef | undefined {
  if (raw === undefined) return undefined;
  try {
    return harnessModelRefFromKey(raw);
  } catch {
    throw new RpcError("related-thread/invalid-request", "Invalid Side Chat model selection.");
  }
}

function extractTextFromUserContent(content: unknown): string {
  if (typeof content === "string") return content.trim();
  if (!Array.isArray(content)) return "";
  const parts: string[] = [];
  for (const entry of content) {
    if (typeof entry === "string" && entry.trim()) {
      parts.push(entry.trim());
    } else if (isRecord(entry) && typeof entry.text === "string" && entry.text.trim()) {
      parts.push(entry.text.trim());
    }
  }
  return parts.join("\n").trim();
}

function clipHead(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const budget = Math.max(0, maxChars - USER_TRUNCATED_MARKER.length);
  const sliced = value.slice(0, budget).replace(/[\ud800-\udbff]$/u, "");
  return `${sliced.trimEnd()}${USER_TRUNCATED_MARKER}`;
}

function clipTail(value: string, maxChars: number): string {
  if (value.length <= maxChars) return value;
  const budget = Math.max(0, maxChars - ASSISTANT_TRUNCATED_MARKER.length);
  const sliced = value.slice(value.length - budget).replace(/^[\udc00-\udfff]/u, "");
  return `${ASSISTANT_TRUNCATED_MARKER}${sliced.trimStart()}`;
}

function extractTurnExcerpt(turn: ChTurn): { user?: string; assistant?: string } {
  const userParts: string[] = [];
  const assistantAllParts: string[] = [];
  const assistantFinalParts: string[] = [];
  for (const item of (turn.items ?? []) as ChItem[]) {
    if (item.type === "userMessage") {
      const text = extractTextFromUserContent(item.content);
      if (text) userParts.push(text);
    } else if (item.type === "agentMessage") {
      const text = String(item.codexhostNativeText ?? item.text ?? "").trim();
      if (!text) continue;
      assistantAllParts.push(text);
      if (item.phase === "final" || item.phase === "final_answer") {
        assistantFinalParts.push(text);
      }
    }
  }
  const user =
    userParts.length > 0 ? clipHead(userParts.join("\n"), MAX_TURN_SNIPPET_CHARS) : undefined;
  const assistantRaw =
    assistantFinalParts.length > 0
      ? assistantFinalParts.at(-1)
      : assistantAllParts.length > 0
        ? assistantAllParts.join("\n")
        : undefined;
  const assistant = assistantRaw ? clipTail(assistantRaw, MAX_TURN_SNIPPET_CHARS) : undefined;
  return { ...(user ? { user } : {}), ...(assistant ? { assistant } : {}) };
}

/**
 * Read a bounded recent slice of the parent Thread's completed turns (strictly read-only)
 * to seed a cross-Harness or non-forkable attached Side Chat.
 */
export async function buildParentSideChatContext(
  host: ChHostClient,
  parentThread: ChThread,
  parentOwner: ThreadOwnership,
): Promise<{ text: string; turnCount: number }> {
  let completedTurnsDesc: ChTurn[] = [];
  let inProgressTurnCount = 0;
  let totalCompletedTurns: number | undefined;
  let hasMorePages = false;
  try {
    if (parentOwner.owner === "codex" && parentThread.historyMode === "legacy") {
      const full = await host.request<{ thread?: ChThread }>("thread/read", {
        threadId: parentThread.id,
        includeTurns: true,
      });
      const turns = full.thread?.turns ?? [];
      inProgressTurnCount = turns.filter(
        (turn) => turn.status === "inProgress" || turn.status === "running",
      ).length;
      const completed = turns.filter((turn) => turn.status === "completed");
      totalCompletedTurns = completed.length;
      completedTurnsDesc = completed.slice(-MAX_SUMMARY_TURNS).reverse();
    } else {
      const page = await host.request<{ data?: ChTurn[]; nextCursor?: string | null }>(
        "thread/turns/list",
        {
          threadId: parentThread.id,
          cursor: null,
          limit: MAX_SUMMARY_TURNS * 2,
          sortDirection: "desc",
          itemsView: "full",
        },
      );
      const turns = page.data ?? [];
      inProgressTurnCount = turns.filter(
        (turn) => turn.status === "inProgress" || turn.status === "running",
      ).length;
      completedTurnsDesc = turns.filter((turn) => turn.status === "completed");
      hasMorePages = Boolean(page.nextCursor);
    }
  } catch {
    completedTurnsDesc = [];
    inProgressTurnCount = 0;
    totalCompletedTurns = undefined;
    hasMorePages = false;
  }

  const sectionsNewestFirst: string[] = [];
  let totalChars = 0;
  let includedTurns = 0;
  let omittedByLimitOrBudget = false;
  let skippedEmptyCompletedTurns = 0;
  for (const turn of completedTurnsDesc) {
    if (includedTurns >= MAX_SUMMARY_TURNS) {
      omittedByLimitOrBudget = true;
      break;
    }
    const excerpt = extractTurnExcerpt(turn);
    if (!excerpt.user && !excerpt.assistant) {
      skippedEmptyCompletedTurns += 1;
      continue;
    }
    const lines: string[] = [];
    if (excerpt.user) lines.push(`User: ${excerpt.user}`);
    if (excerpt.assistant) lines.push(`Assistant: ${excerpt.assistant}`);
    const block = lines.join("\n");
    if (totalChars + block.length > MAX_SUMMARY_CHARS && sectionsNewestFirst.length > 0) {
      omittedByLimitOrBudget = true;
      break;
    }
    sectionsNewestFirst.push(block);
    totalChars += block.length;
    includedTurns += 1;
  }
  const sections = sectionsNewestFirst.reverse();
  const hasConfirmedOmittedCompleted =
    omittedByLimitOrBudget ||
    skippedEmptyCompletedTurns > 0 ||
    (totalCompletedTurns !== undefined && totalCompletedTurns > includedTurns);

  const headerLines = [
    "<side_chat_context>",
    SIDE_CHAT_BOUNDARY_NOTE,
    `Main thread: thread://${parentThread.id}`,
    ...(nonEmptyString(parentThread.name)
      ? [`Main thread title: ${nonEmptyString(parentThread.name)}`]
      : []),
    ...(parentThread.cwd ? [`Workspace: ${parentThread.cwd}`] : []),
  ];
  if (inProgressTurnCount > 0) {
    const label = inProgressTurnCount === 1 ? "turn" : "turns";
    headerLines.push(
      `Main thread status: ${String(inProgressTurnCount)} ${label} in progress (omitted from snapshot).`,
    );
  }
  if (sections.length > 0) {
    let turnsHeading = `Recent main conversation turns (${String(includedTurns)}):`;
    if (totalCompletedTurns !== undefined && hasConfirmedOmittedCompleted) {
      turnsHeading = `Recent main conversation turns (${String(includedTurns)} of ${String(totalCompletedTurns)} completed; earlier turns omitted):`;
    } else if (hasConfirmedOmittedCompleted) {
      turnsHeading = `Recent main conversation turns (${String(includedTurns)}; earlier completed turns omitted):`;
    } else if (hasMorePages) {
      turnsHeading = `Recent main conversation turns (${String(includedTurns)}; earlier turns not read):`;
    }
    headerLines.push(turnsHeading, "", sections.join("\n\n---\n\n"));
  } else if (totalCompletedTurns !== undefined && hasConfirmedOmittedCompleted) {
    const label = totalCompletedTurns === 1 ? "turn" : "turns";
    headerLines.push(
      `Main thread history: ${String(totalCompletedTurns)} completed ${label} omitted (no extractable text excerpts).`,
    );
  } else if (hasConfirmedOmittedCompleted) {
    headerLines.push(
      "Main thread history: earlier completed turns omitted (no extractable text excerpts).",
    );
  } else if (hasMorePages) {
    headerLines.push(
      "Main thread history: earlier turns not read (no extractable text excerpts in recent page).",
    );
  }
  headerLines.push("</side_chat_context>");
  return { text: headerLines.join("\n"), turnCount: includedTurns };
}

/** Compose Side Chat prompt text with optional structured quoted snippets. */
export function composeSideChatPrompt(
  rawText: string,
  quotes?: readonly RelatedSideChatQuote[],
): string {
  const cleanedQuotes = (quotes ?? [])
    .map((quote) => ({
      text: quote.text.trim(),
      source: quote.source?.trim() || undefined,
      annotation: quote.annotation?.trim() || undefined,
    }))
    .filter((quote) => quote.text.length > 0);
  const body = rawText.trim();
  if (cleanedQuotes.length === 0) return body;

  const formattedQuotes = cleanedQuotes.map((quote) => {
    const quotedLines = quote.text
      .split(/\r?\n/u)
      .map((line) => (line.length > 0 ? `> ${line}` : ">"))
      .join("\n");
    const block = quote.source ? `> **${quote.source}**\n${quotedLines}` : quotedLines;
    return quote.annotation ? `${block}\n\nComment: ${quote.annotation}` : block;
  });
  return body.length > 0
    ? `${formattedQuotes.join("\n\n")}\n\n${body}`
    : formattedQuotes.join("\n\n");
}

async function injectSideChatContext(
  host: ChHostClient,
  threadId: string,
  text: string,
): Promise<boolean> {
  try {
    await host.request("thread/inject_items", {
      threadId,
      items: [
        {
          type: "message",
          role: "user",
          content: [{ type: "input_text", text }],
        },
      ],
    });
    return true;
  } catch {
    // Non-fatal: older Hosts or Harnesses without inject_items still allow Side Chat replies,
    // but callers must reflect the uninjected state instead of claiming summary mode.
    return false;
  }
}

function sideChatThinking(value: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  const parsed = harnessThinkingOptionIdSchema.safeParse(value);
  if (!parsed.success)
    throw new RpcError("related-thread/invalid-request", "Invalid Thinking option.");
  return parsed.data;
}

async function applySideChatModelSelection(
  host: ChHostClient,
  threadId: string,
  modelRef: HarnessModelRef | undefined,
  reasoningEffort: string | undefined,
): Promise<void> {
  if (modelRef) {
    await host.request("codexhost/thread/model/select", {
      threadId,
      model: modelRef,
    });
  }
  if (reasoningEffort) {
    await host.request("codexhost/thread/thinking/select", {
      threadId,
      thinkingOptionId: reasoningEffort,
    });
  }
}

function harnessModesOf(inspection: unknown): Array<{ id: string; dangerous: boolean }> {
  if (!isRecord(inspection) || inspection.status !== "ready") return [];
  const modes = isRecord(inspection.permissionModes) ? inspection.permissionModes.modes : undefined;
  if (!Array.isArray(modes)) return [];
  return modes.flatMap((entry) => {
    const id = isRecord(entry) ? nonEmptyString(entry.id) : undefined;
    return id ? [{ id, dangerous: isRecord(entry) && entry.dangerous === true }] : [];
  });
}

/**
 * Permission mode IDs are Harness-specific; only carry the source's dangerous bypass intent to a
 * target-advertised mode instead of copying raw IDs or mapping complex modes like plan/acceptEdits.
 */
async function inheritedSideChatPermissionMode(input: {
  host: ChHostClient;
  parentThread: ChThread;
  parentHarnessId: string;
  targetHarnessId: string;
}): Promise<HarnessPermissionModeId | undefined> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const check = async (): Promise<HarnessPermissionModeId | undefined> => {
    const inspectHarness = async (harnessId: string) =>
      harnessModesOf(
        await input.host.request("codexhost/harness/inspect", {
          harnessId,
          ...(input.parentThread.cwd ? { cwd: input.parentThread.cwd } : {}),
        }),
      );
    const threadInspection = await input.host.request<unknown>("codexhost/thread/inspect", {
      threadId: input.parentThread.id,
    });
    const parentModeId = isRecord(threadInspection)
      ? nonEmptyString(threadInspection.effectivePermissionModeId)
      : undefined;
    if (!parentModeId) return undefined;
    const parentModes = await inspectHarness(input.parentHarnessId);
    if (!parentModes.some((mode) => mode.id === parentModeId && mode.dangerous)) return undefined;
    const targetModes = (await inspectHarness(input.targetHarnessId)).filter(
      (mode) => mode.dangerous,
    );
    // bypassPermissions can still prompt on HIGH/CRITICAL actions; prefer fullAccess where offered.
    const chosen =
      (targetModes.some((mode) => mode.id === parentModeId) ? parentModeId : undefined) ??
      targetModes.find((mode) => mode.id !== "bypassPermissions")?.id ??
      targetModes[0]?.id;
    const parsed = harnessPermissionModeIdSchema.safeParse(chosen);
    return parsed.success ? parsed.data : undefined;
  };
  try {
    return await Promise.race([
      check(),
      new Promise<undefined>((resolve) => {
        timer = setTimeout(() => resolve(undefined), SIDE_CHAT_PERMISSION_INHERIT_TIMEOUT_MS);
      }),
    ]);
  } catch {
    return undefined;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function startAttachedExternalSideChat(input: {
  host: ChHostClient;
  parentThread: ChThread;
  parentOwner: ThreadOwnership;
  parentHarnessId: string;
  targetHarnessId: string;
  modelRef?: HarnessModelRef;
  reasoningEffort?: string;
  title?: string;
  fallbackNotice: string;
}): Promise<SideChatCreateExecutionResult> {
  const { host, parentThread, parentOwner, targetHarnessId, modelRef, reasoningEffort } = input;
  const route = harnessPluginRouteSchema.safeParse({
    harnessId: targetHarnessId,
    ...(modelRef ? { model: modelRef } : {}),
    ...(reasoningEffort ? { thinkingOptionId: reasoningEffort } : {}),
  });
  if (!route.success) {
    throw new RpcError(
      "related-thread/invalid-request",
      `Invalid target Harness or model selection for '${targetHarnessId}'.`,
    );
  }
  const summary = await buildParentSideChatContext(host, parentThread, parentOwner);
  const permissionModeId = await inheritedSideChatPermissionMode({
    host,
    parentThread,
    parentHarnessId: input.parentHarnessId,
    targetHarnessId,
  });
  const started = await host.request<{ thread?: ChThread }>("thread/start", {
    cwd: parentThread.cwd,
    model: encodeHarnessPluginRoute(
      permissionModeId ? { ...route.data, permissionModeId } : route.data,
    ),
    ephemeral: false,
    historyMode: "paginated",
    attachedToThreadId: parentThread.id,
  });
  const child = started?.thread;
  const childId = nonEmptyString(child?.id);
  if (!child || !childId || childId === parentThread.id) {
    throw new RpcError(
      "related-thread/create-failed",
      "Host did not return a valid attached Side Chat Thread.",
    );
  }
  if (child.attachedToThreadId !== parentThread.id) {
    await host.request("thread/delete", { threadId: childId }).catch(() => undefined);
    throw new RpcError(
      "related-thread/cross-harness-unsupported",
      "Current Host does not support attaching a cross-Harness Side Chat.",
    );
  }
  const injected = await injectSideChatContext(host, childId, summary.text);
  const title = nonEmptyString(input.title);
  if (title) {
    await host
      .request("thread/name/set", { threadId: childId, name: title })
      .catch(() => undefined);
  }
  const hasSummary = injected && summary.turnCount > 0;
  const fallbackNotice = !injected
    ? summary.turnCount > 0
      ? "Started an attached Side Chat without main-thread context because context injection failed."
      : `${input.fallbackNotice} Side Chat boundary injection failed; replies stay isolated by thread.`
    : input.fallbackNotice;
  return {
    childId,
    contextMode: hasSummary ? "summary" : "empty",
    fallbackNotice,
  };
}

/**
 * Create a persistent attached Side Chat for a verified visible parent Thread.
 * Uses native attached `thread/fork` when same-Harness fork is supported, and gracefully degrades
 * to a summary-seeded attached external Side Chat when crossing Harnesses or when fork is unsupported.
 */
export async function createAttachedSideChat(input: {
  host: ChHostClient;
  parentThread: ChThread;
  parentOwner: ThreadOwnership;
  parentHarnessId: string;
  harnessId?: string;
  model?: string;
  reasoningEffort?: string;
  title?: string;
}): Promise<SideChatCreateExecutionResult> {
  const { host, parentThread, parentOwner, parentHarnessId } = input;
  const targetHarnessId = nonEmptyString(input.harnessId) ?? parentHarnessId;
  const modelRef = parseOptionalModelRef(input.model);
  const reasoningEffort =
    targetHarnessId === "codex"
      ? nonEmptyString(input.reasoningEffort)
      : sideChatThinking(input.reasoningEffort);
  const title = nonEmptyString(input.title);

  if (targetHarnessId === parentHarnessId) {
    if (parentOwner.owner === "codex") {
      const nativeModel = modelRef ? officialCodexModelSelection(modelRef) : undefined;
      const forked = await host.request<{ thread?: ChThread }>("thread/fork", {
        threadId: parentThread.id,
        attachToSource: true,
        excludeTurns: true,
        ...nativeModel,
        ...(reasoningEffort ? { config: { model_reasoning_effort: reasoningEffort } } : {}),
      });
      const child = forked?.thread;
      const childId = nonEmptyString(child?.id);
      if (!child || !childId || childId === parentThread.id) {
        throw new RpcError(
          "related-thread/create-failed",
          "Codex did not confirm a distinct Side Chat Thread.",
        );
      }
      const injected = await injectSideChatContext(host, childId, SIDE_CHAT_BOUNDARY_NOTE);
      if (title) {
        await host
          .request("thread/name/set", { threadId: childId, name: title })
          .catch(() => undefined);
      }
      return {
        childId,
        contextMode: "fork",
        ...(!injected
          ? {
              fallbackNotice:
                "Side Chat forked main-thread history, but boundary context injection failed.",
            }
          : {}),
      };
    }

    let forked: { thread?: ChThread };
    try {
      forked = await host.request<{ thread?: ChThread }>("thread/fork", {
        threadId: parentThread.id,
        attachToSource: true,
        excludeTurns: true,
      });
    } catch (error) {
      if (!isForkUnsupportedFallbackError(error)) throw error;
      return startAttachedExternalSideChat({
        host,
        parentThread,
        parentOwner,
        parentHarnessId,
        targetHarnessId,
        ...(modelRef ? { modelRef } : {}),
        ...(reasoningEffort ? { reasoningEffort } : {}),
        ...(title ? { title } : {}),
        fallbackNotice:
          "Native fork is unavailable for this session; started an attached Side Chat with a recent context summary.",
      });
    }

    const child = forked?.thread;
    const childId = nonEmptyString(child?.id);
    if (!child || !childId || childId === parentThread.id) {
      throw new RpcError(
        "related-thread/create-failed",
        "Host did not confirm a distinct Side Chat Thread.",
      );
    }
    if (modelRef || reasoningEffort) {
      try {
        await applySideChatModelSelection(host, childId, modelRef, reasoningEffort);
      } catch (error) {
        let deleted = false;
        try {
          await host.request("thread/delete", { threadId: childId });
          deleted = true;
        } catch {
          deleted = false;
        }
        if (deleted) {
          throw error;
        }
        throw new RpcError(
          "related-thread/create-failed",
          `Side Chat model configuration failed after fork: ${
            error instanceof Error ? error.message : String(error)
          }`,
          { childId },
        );
      }
    }
    const injected = await injectSideChatContext(host, childId, SIDE_CHAT_BOUNDARY_NOTE);
    if (title) {
      await host
        .request("thread/name/set", { threadId: childId, name: title })
        .catch(() => undefined);
    }
    return {
      childId,
      contextMode: "fork",
      ...(!injected
        ? {
            fallbackNotice:
              "Side Chat forked main-thread history, but boundary context injection failed.",
          }
        : {}),
    };
  }

  if (targetHarnessId === "codex") {
    throw new RpcError(
      "related-thread/cross-harness-unsupported",
      "Codex cannot attach a Side Chat to a conversation owned by another Harness. Choose the current Harness or an external Harness.",
    );
  }

  return startAttachedExternalSideChat({
    host,
    parentThread,
    parentOwner,
    parentHarnessId,
    targetHarnessId,
    ...(modelRef ? { modelRef } : {}),
    ...(reasoningEffort ? { reasoningEffort } : {}),
    ...(title ? { title } : {}),
    fallbackNotice:
      "Cross-Harness Side Chat started with a recent context summary from the main thread.",
  });
}

/**
 * Send one user message (plus optional quotes, inline images & model switch) to a verified
 * attached Side Chat. Images pass through the main conversation's image gate, which validates the
 * batch, saves the bytes, and leaves only their path references in the Turn text.
 */
export async function sendAttachedSideChatMessage(input: {
  host: ChHostClient;
  owner?: ThreadOwnership["owner"];
  thread: ChThread;
  text: string;
  quotes?: readonly RelatedSideChatQuote[];
  images?: readonly RelatedSideChatImage[];
  webImages?: Pick<WebImages, "prepare">;
  model?: string;
  reasoningEffort?: string;
  requestId?: string;
}): Promise<{ turnId?: string }> {
  if (input.thread.archived === true) {
    throw new RpcError(
      "related-thread/archived",
      "Archived Side Chats are read-only and cannot accept new messages.",
    );
  }
  const composedText = composeSideChatPrompt(input.text, input.quotes);
  const images = input.images ?? [];
  if (!composedText && images.length === 0) {
    throw new RpcError("related-thread/invalid-request", "Side Chat message cannot be empty.");
  }
  let prompt: ReadonlyArray<{ type: "text"; text: string }> = [
    { type: "text", text: composedText },
  ];
  if (images.length > 0) {
    if (!input.webImages) {
      throw new RpcError(
        "session/attachment-invalid",
        "This Web connection does not store Side Chat images.",
        { reason: "ATTACHMENTS_UNAVAILABLE" },
      );
    }
    // Validate and save every image before any model switch or Turn reaches the Host.
    prompt = input.webImages.prepare([
      ...prompt,
      ...images.map((image) => ({
        type: "image" as const,
        data: image.data,
        mediaType: image.mediaType,
      })),
    ]);
  }
  const modelRef = parseOptionalModelRef(input.model);
  const reasoningEffort =
    input.owner === "codex"
      ? nonEmptyString(input.reasoningEffort)
      : sideChatThinking(input.reasoningEffort);
  if (modelRef || reasoningEffort) {
    await applySideChatModelSelection(input.host, input.thread.id, modelRef, reasoningEffort);
  }
  const startedRaw = await input.host.request("turn/start", {
    threadId: input.thread.id,
    input: prompt.map((part) => ({ type: "text", text: part.text, text_elements: [] })),
    ...(input.requestId ? { clientUserMessageId: input.requestId } : {}),
  });
  let turnId: string | undefined;
  if (isRecord(startedRaw)) {
    const turn = isRecord(startedRaw.turn) ? startedRaw.turn : undefined;
    if (typeof turn?.id === "string" && turn.id.length > 0) {
      turnId = turn.id;
    } else if (typeof startedRaw.turnId === "string" && startedRaw.turnId.length > 0) {
      turnId = startedRaw.turnId;
    }
  }
  return turnId ? { turnId } : {};
}

/** Interrupt the active Turn of a verified attached Side Chat without calling `thread/resume`. */
export async function interruptAttachedSideChat(input: {
  host: ChHostClient;
  parentId: string;
  thread: ChThread;
  owner: ThreadOwnership;
  harnessId: string;
}): Promise<void> {
  const { host, parentId, thread, owner, harnessId } = input;
  if (thread.archived === true) {
    throw new RpcError(
      "related-thread/archived",
      "Archived Side Chats are read-only and cannot be interrupted.",
    );
  }
  const page = await readSafeRelatedHistoryPage({
    host,
    thread,
    parentId,
    kind: "sidechat",
    owner: owner.owner,
    harnessId,
    cursor: null,
    limit: 5,
  });
  const activeTurn = [...page.turns]
    .reverse()
    .find((turn) => turn.status === "inProgress" || turn.status === "running");
  const turnId = activeTurn?.id;
  if (!turnId) {
    const statusType = thread.status?.type;
    if (statusType === "active" || statusType === "running" || statusType === "inProgress") {
      throw new RpcError(
        "related-thread/stop-unavailable",
        "Side Chat reports active work, but no interruptible Turn ID is available.",
      );
    }
    return;
  }
  await host.request("turn/interrupt", {
    threadId: thread.id,
    turnId,
  });
}
