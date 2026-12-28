import { createHash } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

import { grokUnifiedProjectSlug } from "../src/native-storage.js";

function encodeVarint(value: number): Buffer {
  const bytes: number[] = [];
  let remaining = value;
  while (remaining >= 0x80) {
    bytes.push((remaining & 0x7f) | 0x80);
    remaining = Math.floor(remaining / 128);
  }
  bytes.push(remaining & 0x7f);
  return Buffer.from(bytes);
}

function pbBytes(field: number, value: Uint8Array | string): Buffer {
  const buf = typeof value === "string" ? Buffer.from(value, "utf8") : Buffer.from(value);
  return Buffer.concat([encodeVarint(field * 8 + 2), encodeVarint(buf.length), buf]);
}

function pbVarint(field: number, value: number): Buffer {
  return Buffer.concat([encodeVarint(field * 8), encodeVarint(value)]);
}

function sha256(data: Uint8Array): Buffer {
  return createHash("sha256").update(data).digest();
}

export interface UnifiedFixtureTurn {
  promptId: string;
  requestId?: string;
  userText: string;
  assistantText?: string;
  reasoningText?: string;
  toolCall?: {
    callId: string;
    toolName: string;
    args: Record<string, unknown>;
    resultText: string;
    isError?: boolean;
  };
  /** 1 = end_turn, 2 = cancelled, 3 = error */
  statusCode?: 1 | 2 | 3;
  isSubagent?: boolean;
}

export interface WriteUnifiedGrokSessionOptions {
  cwd: string;
  sessionId: string;
  title?: string;
  createdAtMs?: number;
  updatedAtMs?: number;
  turns?: UnifiedFixtureTurn[];
  usage?: Record<string, unknown>;
  pendingRewind?: { prompts_before: number; reset_failed?: boolean };
  forkParentId?: string;
  forkCreatedAt?: string;
  leasePid?: number;
  subagentParentId?: string;
}

/**
 * Writes a real-schema Grok 2.0.x `[unified]` session under
 * `$grokHome/agent-host/sessions/<sessionId>/` (`meta.json`, `session.sqlite`, optional
 * `usage.json`, `pending_rewind.json`, fork sidecars, and lease lock).
 */
export async function writeUnifiedGrokSession(
  grokHome: string,
  options: WriteUnifiedGrokSessionOptions,
): Promise<string> {
  const resolvedCwd = path.resolve(options.cwd);
  const sessionDir = path.join(grokHome, "agent-host", "sessions", options.sessionId);
  await mkdir(sessionDir, { recursive: true });

  const blobs = new Map<string, Buffer>();
  const putBlob = (data: Buffer): Buffer => {
    const hash = sha256(data);
    blobs.set(hash.toString("hex"), data);
    return hash;
  };

  const turns = options.turns ?? [];
  let rootHex: string;
  if (turns.length === 0) {
    const empty = putBlob(Buffer.alloc(0));
    rootHex = empty.toString("hex");
  } else {
    const rootParts: Buffer[] = [];
    for (let index = 0; index < turns.length; index += 1) {
      const turn = turns[index]!;
      const requestId = turn.requestId ?? `req-${index}-${turn.promptId}`;
      const userContent: Array<Record<string, unknown>> = [];
      if (turn.isSubagent) {
        userContent.push({
          type: "text",
          text: "<system_reminder>\nYou are running as a subagent under a parent agent.\n</system_reminder>",
        });
      }
      userContent.push({
        type: "text",
        text: `<user_query>\n${turn.userText}\n</user_query>`,
      });
      const userJsonHash = putBlob(
        Buffer.from(
          JSON.stringify({
            role: "user",
            content: userContent,
            providerOptions: { cursor: { requestId } },
          }),
          "utf8",
        ),
      );
      rootParts.push(pbBytes(1, userJsonHash));

      if (turn.toolCall) {
        const assistantToolContent: Array<Record<string, unknown>> = [];
        if (turn.reasoningText) {
          assistantToolContent.push({ type: "reasoning", text: turn.reasoningText });
        }
        assistantToolContent.push({
          type: "tool-call",
          toolCallId: turn.toolCall.callId,
          toolName: turn.toolCall.toolName,
          args: turn.toolCall.args,
        });
        rootParts.push(
          pbBytes(
            1,
            putBlob(
              Buffer.from(
                JSON.stringify({ role: "assistant", content: assistantToolContent }),
                "utf8",
              ),
            ),
          ),
        );
        rootParts.push(
          pbBytes(
            1,
            putBlob(
              Buffer.from(
                JSON.stringify({
                  role: "tool",
                  id: turn.toolCall.callId,
                  content: [
                    {
                      type: "tool-result",
                      toolCallId: turn.toolCall.callId,
                      toolName: turn.toolCall.toolName,
                      result: turn.toolCall.resultText,
                      experimental_content: [{ type: "text", text: turn.toolCall.resultText }],
                    },
                  ],
                  providerOptions: {
                    cursor: {
                      highLevelToolCallResult: {
                        output: turn.toolCall.resultText,
                        isError: turn.toolCall.isError === true,
                      },
                    },
                  },
                }),
                "utf8",
              ),
            ),
          ),
        );
      }

      if (turn.assistantText || (turn.reasoningText && !turn.toolCall)) {
        const parts: Array<Record<string, unknown>> = [];
        if (turn.reasoningText && !turn.toolCall) {
          parts.push({ type: "reasoning", text: turn.reasoningText });
        }
        if (turn.assistantText) {
          parts.push({ type: "text", text: turn.assistantText });
        }
        rootParts.push(
          pbBytes(
            1,
            putBlob(Buffer.from(JSON.stringify({ role: "assistant", content: parts }), "utf8")),
          ),
        );
      }

      const userBlobHash = putBlob(
        Buffer.concat([pbBytes(1, turn.userText), pbBytes(2, turn.promptId)]),
      );
      const outcomeMsg = pbBytes(
        5,
        Buffer.concat([pbBytes(1, requestId), pbVarint(2, turn.statusCode ?? 1)]),
      );
      const turnMeta = Buffer.concat([pbBytes(1, turn.promptId), outcomeMsg]);
      const turnMsg = Buffer.concat([
        pbBytes(1, userBlobHash),
        pbBytes(3, requestId),
        pbBytes(10, turn.promptId),
        pbBytes(1000, turnMeta),
      ]);
      const containerHash = putBlob(pbBytes(1, turnMsg));
      rootParts.push(pbBytes(8, containerHash));
    }
    rootParts.push(pbBytes(9, `file://${resolvedCwd}`));
    rootHex = putBlob(Buffer.concat(rootParts)).toString("hex");
  }

  const createdAtMs = options.createdAtMs ?? 1_797_224_600_000;
  const updatedAtMs = options.updatedAtMs ?? createdAtMs + 1_000;
  const sqlitePath = path.join(sessionDir, "session.sqlite");
  const db = new DatabaseSync(sqlitePath);
  try {
    db.exec(
      "CREATE TABLE IF NOT EXISTS ItemTable (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)",
    );
    db.exec(
      "CREATE TABLE IF NOT EXISTS cursorDiskKV (key TEXT UNIQUE ON CONFLICT REPLACE, value BLOB)",
    );
    db.prepare("INSERT OR REPLACE INTO ItemTable (key, value) VALUES (?, ?)").run(
      "agentHost:sessionManifest",
      JSON.stringify({
        sessionId: options.sessionId,
        origin: "host-native",
        createdAtMs,
        migratedBlobCount: 0,
        manifestVersion: 1,
        latestRootBlobIdHex: rootHex,
      }),
    );
    const insertBlob = db.prepare("INSERT OR REPLACE INTO cursorDiskKV (key, value) VALUES (?, ?)");
    for (const [hex, data] of blobs) {
      insertBlob.run(`agentKv:blob:${hex}`, data);
    }
  } finally {
    db.close();
  }

  await writeFile(
    path.join(sessionDir, "meta.json"),
    JSON.stringify({
      schemaVersion: 1,
      sessionId: options.sessionId,
      origin: options.forkParentId ? "migrated-from-renderer-cas" : "host-native",
      createdAtMs,
      updatedAtMs,
      ...(options.title !== undefined ? { title: options.title } : {}),
      isArchived: false,
      workspacePaths: [resolvedCwd],
      latestRootBlobIdHex: rootHex,
    }),
  );

  if (options.usage) {
    await writeFile(path.join(sessionDir, "usage.json"), JSON.stringify(options.usage));
  }
  if (options.pendingRewind) {
    await writeFile(
      path.join(sessionDir, "pending_rewind.json"),
      JSON.stringify(options.pendingRewind),
    );
  }
  if (options.forkParentId) {
    await writeFile(path.join(sessionDir, "grok-fork"), options.forkParentId);
  }
  if (options.forkCreatedAt) {
    await writeFile(path.join(sessionDir, "grok-fork-created-at"), options.forkCreatedAt);
  }
  if (options.leasePid !== undefined) {
    const leasesDir = path.join(grokHome, "agent-host", "session-leases");
    await mkdir(leasesDir, { recursive: true });
    await writeFile(
      path.join(leasesDir, `${options.sessionId}.lock`),
      `${options.leasePid}\n/tmp/daemon.sock\n${options.leasePid}\n1797224600000000\n`,
    );
  }
  if (options.subagentParentId) {
    const subagentsDir = path.join(
      grokHome,
      "agent-host",
      "projects",
      grokUnifiedProjectSlug(resolvedCwd),
      "agent-transcripts",
      options.subagentParentId,
      "subagents",
    );
    await mkdir(subagentsDir, { recursive: true });
    await writeFile(path.join(subagentsDir, `${options.sessionId}.jsonl`), "");
  }

  return sessionDir;
}
