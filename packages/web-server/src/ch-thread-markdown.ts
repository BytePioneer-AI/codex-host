/** Format a full CH Thread conversation into clean Markdown for clipboard export. */
import { basename } from "node:path";
import {
  stripDelegationMentionFooter,
  stripDelegationMentions,
  type WebThreadMarkdownResult,
} from "@codexhost/shared-contracts";
import { externalImportHistoryItems, IMPORTED_TURN } from "./ch-external-import-history.ts";
import type { ChHostClient } from "./ch-host-client.ts";
import { isAutoResumeMessage, isNativeResumeMessage } from "./ch-resume.ts";
import { threadListTitle } from "./ch-thread-title.ts";
import type { ChItem, ChThread, ChTurn } from "./ch-thread-view.ts";
import { imagePath, nativeUserInput } from "./native-user-input.ts";
import { RpcError } from "./transport.ts";

const MARKDOWN_PAGE_LIMIT = 50;
const MAX_MARKDOWN_PAGES = 200;
const IMPORTED_TOOL_CALL =
  /^\[external_agent_tool_call: [^\]\n]+\]\n[\s\S]*\n\[\/external_agent_tool_call\]$/u;
const IMPORTED_TOOL_RESULT =
  /^\[external_agent_tool_result\]\n(?:[\s\S]*\n)?\[\/external_agent_tool_result\]$/u;

function isImportedToolCompatItem(turn: ChTurn, item: ChItem): boolean {
  if (turn.status !== "completed" || !IMPORTED_TURN.test(turn.id)) return false;
  if (item.type !== "agentMessage" || item.phase != null || typeof item.text !== "string") {
    return false;
  }
  return IMPORTED_TOOL_CALL.test(item.text) || IMPORTED_TOOL_RESULT.test(item.text);
}

interface TurnsPage {
  data: ChTurn[];
  nextCursor: string | null;
}

interface MarkdownEntry {
  role: "User" | "Assistant";
  body: string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isMethodUnavailableError(error: unknown): boolean {
  if (error instanceof RpcError) {
    if (error.code === "host/method-unavailable") return true;
    const hostCode = (error.details as { hostCode?: unknown } | undefined)?.hostCode;
    if (hostCode === -32601) return true;
  }
  return (
    typeof error === "object" &&
    error !== null &&
    "code" in error &&
    (error.code === -32601 || error.code === "host/method-unavailable")
  );
}

function normalizeBlock(text: string): string {
  return text.replace(/\r\n?/gu, "\n").trim();
}

function labelFromPath(filePath: string): string {
  const normalized = filePath.replace(/\\/gu, "/");
  return basename(normalized) || filePath;
}

function formatUserText(text: string): string {
  return normalizeBlock(stripDelegationMentions(stripDelegationMentionFooter(text)).text);
}

function formatUserMessage(item: ChItem): string {
  if (!Array.isArray(item.content)) {
    return typeof item.text === "string" ? formatUserText(item.text) : "";
  }
  const textParts: string[] = [];
  const attachments: string[] = [];
  for (const part of nativeUserInput(item.content)) {
    switch (part.type) {
      case "text": {
        const clean = formatUserText(part.text);
        if (clean) textParts.push(clean);
        break;
      }
      case "nativeImage": {
        const resolved = imagePath(part.source);
        const label = part.name?.trim() || (resolved ? labelFromPath(resolved) : "");
        attachments.push(label ? `[image: ${label}]` : "[image]");
        break;
      }
      case "nativeFile": {
        const range =
          part.startLine !== undefined && part.endLine !== undefined
            ? ` (lines ${String(part.startLine)}-${String(part.endLine)})`
            : part.startLine !== undefined
              ? ` (line ${String(part.startLine)})`
              : "";
        attachments.push(`[file: ${part.name}${range}]`);
        break;
      }
      case "other": {
        if (!isRecord(part.value)) break;
        if (part.value.type === "input_text" && typeof part.value.text === "string") {
          const clean = formatUserText(part.value.text);
          if (clean) textParts.push(clean);
        } else if (
          part.value.type === "mention" &&
          typeof part.value.name === "string" &&
          part.value.name.trim()
        ) {
          attachments.push(`@${part.value.name.trim()}`);
        }
        break;
      }
    }
  }
  const sections: string[] = [];
  if (textParts.length > 0) sections.push(textParts.join("\n\n"));
  if (attachments.length > 0) sections.push(attachments.join(" "));
  return sections.join("\n\n");
}

function assistantItemText(item: ChItem): string {
  const raw = item.codexhostNativeText ?? item.text;
  return typeof raw === "string" ? normalizeBlock(raw) : "";
}

function isSubstantiveAssistantPhase(phase: unknown): boolean {
  return phase === undefined || phase === null || phase === "final" || phase === "final_answer";
}

function flushAssistantSegment(segment: readonly ChItem[], out: MarkdownEntry[]): boolean {
  const substantive: string[] = [];
  const commentary: string[] = [];
  for (const item of segment) {
    if (item.type === "plan") {
      const text = typeof item.text === "string" ? normalizeBlock(item.text) : "";
      if (text) substantive.push(text);
      continue;
    }
    if (item.type !== "agentMessage") continue;
    const text = assistantItemText(item);
    if (!text) continue;
    if (isSubstantiveAssistantPhase(item.phase)) {
      substantive.push(text);
    } else {
      commentary.push(text);
    }
  }
  // Prefer final/unmarked replies so narration chatter does not bloat token counts when pasted
  // into a new session; fall back to commentary if an interrupted or in-progress turn has no final.
  const chosen = substantive.length > 0 ? substantive : commentary;
  if (chosen.length === 0) return false;
  out.push({ role: "Assistant", body: chosen.join("\n\n") });
  return true;
}

/** Format chronological Turns into clean, token-efficient Markdown with User/Assistant sections. */
export function formatThreadAsMarkdown(
  thread: Pick<ChThread, "name" | "preview">,
  turns: readonly ChTurn[],
): WebThreadMarkdownResult {
  const rawEntries: MarkdownEntry[] = [];
  let turnCount = 0;

  for (const turn of turns) {
    const startCount = rawEntries.length;
    let assistantSegment: ChItem[] = [];
    for (const item of externalImportHistoryItems(turn, turn.items)) {
      if (
        isImportedToolCompatItem(turn, item) ||
        isNativeResumeMessage(item) ||
        isAutoResumeMessage(item)
      )
        continue;
      if (item.type === "userMessage") {
        flushAssistantSegment(assistantSegment, rawEntries);
        assistantSegment = [];
        const userBody = formatUserMessage(item);
        if (userBody) rawEntries.push({ role: "User", body: userBody });
        continue;
      }
      if (item.type === "agentMessage" || item.type === "plan") {
        assistantSegment.push(item);
      }
    }
    flushAssistantSegment(assistantSegment, rawEntries);
    if (rawEntries.length > startCount) turnCount += 1;
  }

  if (rawEntries.length === 0) {
    return { markdown: "", turnCount: 0 };
  }

  // Merge consecutive blocks from the same speaker so adjacent turns/segments do not repeat headings.
  const merged: MarkdownEntry[] = [];
  for (const entry of rawEntries) {
    const previous = merged.at(-1);
    if (previous && previous.role === entry.role) {
      previous.body = `${previous.body}\n\n${entry.body}`;
    } else {
      merged.push({ ...entry });
    }
  }

  const sections: string[] = [];
  const title = normalizeBlock(threadListTitle(thread as ChThread));
  if (title) sections.push(`# ${title}`);
  for (const entry of merged) {
    sections.push(`## ${entry.role}\n\n${entry.body}`);
  }
  return {
    markdown: sections.join("\n\n"),
    turnCount,
  };
}

/** Read a Thread's complete chronological history via paginated `thread/turns/list` (with legacy fallback). */
export async function readThreadMarkdown(
  host: ChHostClient,
  threadId: string,
): Promise<WebThreadMarkdownResult> {
  const { thread } = await host.request<{ thread: ChThread }>("thread/read", {
    threadId,
    includeTurns: false,
  });
  if (thread.id !== threadId) {
    throw new RpcError("session/ownership-unconfirmed", "Thread identity was not confirmed.");
  }

  let turns: ChTurn[];
  try {
    const descending: ChTurn[] = [];
    const seenCursors = new Set<string>();
    const seenTurnIds = new Set<string>();
    let cursor: string | null = null;
    for (let pageIndex = 0; pageIndex < MAX_MARKDOWN_PAGES; pageIndex += 1) {
      const page: TurnsPage = await host.request<TurnsPage>("thread/turns/list", {
        threadId,
        cursor,
        limit: MARKDOWN_PAGE_LIMIT,
        sortDirection: "desc",
        itemsView: "full",
      });
      if (
        (page.nextCursor && page.nextCursor === cursor) ||
        (!page.data.length && page.nextCursor)
      ) {
        throw new RpcError("host/history-invalid", "CH history cursor did not advance.");
      }
      for (const turn of page.data) {
        if (seenTurnIds.has(turn.id)) {
          throw new RpcError("host/history-invalid", "CH history repeated a Turn across pages.");
        }
        seenTurnIds.add(turn.id);
        descending.push(turn);
      }
      if (!page.nextCursor) break;
      if (seenCursors.has(page.nextCursor)) {
        throw new RpcError("host/history-invalid", "CH history cursor did not advance.");
      }
      seenCursors.add(page.nextCursor);
      cursor = page.nextCursor;
      if (pageIndex === MAX_MARKDOWN_PAGES - 1) {
        throw new RpcError(
          "host/history-invalid",
          "CH history pagination exceeded its page bound.",
        );
      }
    }
    turns = descending.reverse();
  } catch (error) {
    if (!isMethodUnavailableError(error)) throw error;
    const full = await host.request<{ thread: ChThread }>("thread/read", {
      threadId,
      includeTurns: true,
    });
    if (full.thread.id !== threadId) {
      throw new RpcError("session/ownership-unconfirmed", "Thread identity was not confirmed.");
    }
    turns = full.thread.turns;
  }

  return formatThreadAsMarkdown(thread, turns);
}
