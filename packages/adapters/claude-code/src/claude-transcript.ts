import { createReadStream } from "node:fs";
import path from "node:path";
import { readdir, stat } from "node:fs/promises";
import type { Readable } from "node:stream";

import { sessionImportTitle } from "@codexhost/harness-adapter/session-import";

import { resolveClaudeConfigRoot } from "./claude-sdk.js";

const CLAUDE_NATIVE_TITLE_MAX_LENGTH = 120;
const CLAUDE_TITLE_RECORD = /"(?:ai-title|custom-title|summary)"/u;

/** Open the main-session UTF-8 JSONL stream, or return null if the Session is absent. */
export type ClaudeTranscriptSource = (input: {
  cwd: string;
  sessionId: string;
}) => Promise<Readable | null>;

function projectDirectoryName(cwd: string): string {
  return cwd.replace(/[^A-Za-z0-9]/gu, "-");
}

function configDirectory(environment: NodeJS.ProcessEnv): string {
  return resolveClaudeConfigRoot(environment);
}

async function existingFile(file: string): Promise<boolean> {
  try {
    return (await stat(file)).isFile();
  } catch {
    return false;
  }
}

async function findProjectFile(
  input: { cwd: string; environment: NodeJS.ProcessEnv },
  name: string,
): Promise<string | null> {
  const projectsDirectory = path.join(configDirectory(input.environment), "projects");
  const expected = path.join(projectsDirectory, projectDirectoryName(input.cwd), name);
  if (await existingFile(expected)) return expected;

  let projects: string[];
  try {
    projects = await readdir(projectsDirectory);
  } catch {
    return null;
  }
  for (const project of projects) {
    const candidate = path.join(projectsDirectory, project, name);
    if (await existingFile(candidate)) return candidate;
  }
  return null;
}

export function findClaudeTranscript(input: {
  cwd: string;
  environment: NodeJS.ProcessEnv;
  sessionId: string;
}): Promise<string | null> {
  return findProjectFile(input, `${input.sessionId}.jsonl`);
}

async function* transcriptLines(stream: Readable): AsyncGenerator<string> {
  stream.setEncoding("utf8");
  let pending = "";
  try {
    for await (const chunk of stream) {
      const contents = chunk as string;
      let start = 0;
      let newline: number;
      // Split only on LF: Unicode line separators are valid inside JSON strings.
      while ((newline = contents.indexOf("\n", start)) !== -1) {
        const line = pending + contents.slice(start, newline);
        pending = "";
        yield line;
        start = newline + 1;
      }
      pending += contents.slice(start);
    }
    if (pending.length > 0) yield pending;
  } finally {
    stream.destroy();
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/**
 * Reads the complete append-only Claude Code main-session transcript.
 *
 * The Agent SDK's getSessionMessages() intentionally follows one parentUuid
 * branch. Claude can attach a later prompt to a system record before the prior
 * assistant terminal, which makes that otherwise valid branch omit prior
 * assistant messages. History recovery needs every persisted main-session
 * message and attachment in transcript order instead. Like the native SDK, resolve
 * repeated UUIDs to their last record (including metadata), retaining first-seen order.
 */
export async function readClaudeTranscript(input: {
  cwd: string;
  environment: NodeJS.ProcessEnv;
  sessionId: string;
  openTranscript?: ClaudeTranscriptSource;
}): Promise<unknown[] | null> {
  const file = input.openTranscript ? null : await findClaudeTranscript(input);
  const stream = file
    ? createReadStream(file)
    : await input.openTranscript?.({ cwd: input.cwd, sessionId: input.sessionId });
  return stream ? readTranscriptRecords(stream, input.sessionId) : null;
}

/**
 * Reads one Subagent's complete transcript. Parallel tool calls fork its parentUuid chain, and
 * the Agent SDK's getSubagentMessages() returns a single branch without the other calls and results.
 */
export async function readClaudeSubagentTranscript(input: {
  cwd: string;
  environment: NodeJS.ProcessEnv;
  sessionId: string;
  nativeSubagentId: string;
}): Promise<unknown[] | null> {
  if (/[/\\]/u.test(input.nativeSubagentId)) return null;
  const name = path.join(input.sessionId, "subagents", `agent-${input.nativeSubagentId}.jsonl`);
  const transcript = await findProjectFile(input, name);
  return transcript ? readTranscriptRecords(createReadStream(transcript), input.sessionId) : null;
}

async function readTranscriptRecords(stream: Readable, sessionId: string): Promise<unknown[]> {
  const messages = new Map<string, Record<string, unknown>>();
  for await (const line of transcriptLines(stream)) {
    if (line.trim().length === 0) continue;
    let entry: unknown;
    try {
      entry = JSON.parse(line);
    } catch {
      continue;
    }
    if (
      !isRecord(entry) ||
      (entry.type !== "user" && entry.type !== "assistant" && entry.type !== "attachment") ||
      typeof entry.uuid !== "string" ||
      (entry.type !== "attachment" && !isRecord(entry.message))
    ) {
      continue;
    }
    messages.set(entry.uuid, { ...entry, session_id: sessionId });
  }
  return [...messages.values()];
}

/** Normalizes a title Claude Code persisted for its own Session. */
export function normalizeClaudeNativeTitle(value: unknown): string | null {
  return sessionImportTitle(value, CLAUDE_NATIVE_TITLE_MAX_LENGTH);
}

/**
 * Reads the title Claude Code persisted into the Session transcript. A native `custom-title`
 * wins over the generator's `ai-title`, which wins over a legacy `summary` record; within each
 * kind the last record wins, like Session import. A missing or unreadable transcript, or a
 * record stamped for another Session, contributes nothing: the title is only ever read from
 * what Claude Code wrote, never derived from message text.
 */
export async function readClaudeNativeTitle(input: {
  cwd: string;
  environment: NodeJS.ProcessEnv;
  sessionId: string;
}): Promise<string | null> {
  let transcript: string | null;
  try {
    transcript = await findClaudeTranscript(input);
  } catch {
    return null;
  }
  if (!transcript) return null;
  let customTitle: string | null = null;
  let aiTitle: string | null = null;
  let summaryTitle: string | null = null;
  try {
    for await (const line of transcriptLines(createReadStream(transcript))) {
      if (!CLAUDE_TITLE_RECORD.test(line)) continue;
      let entry: unknown;
      try {
        entry = JSON.parse(line);
      } catch {
        continue;
      }
      if (!isRecord(entry) || entry.isSidechain === true) continue;
      if (typeof entry.sessionId === "string" && entry.sessionId !== input.sessionId) continue;
      if (entry.type === "custom-title") {
        customTitle = normalizeClaudeNativeTitle(entry.customTitle);
      } else if (entry.type === "ai-title") {
        aiTitle = normalizeClaudeNativeTitle(entry.aiTitle);
      } else if (entry.type === "summary") {
        summaryTitle = normalizeClaudeNativeTitle(entry.summary) ?? summaryTitle;
      }
    }
  } catch {
    return null;
  }
  return customTitle ?? aiTitle ?? summaryTitle;
}
