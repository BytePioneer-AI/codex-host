import { readFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createTwoFilesPatch } from "diff";

import {
  parseHostUsage,
  type HistoricalTurnOutcome,
  type HostAgentMessageItem,
  type HostCommandExecutionItem,
  type HostFileChange,
  type HostFileChangeItem,
  type HostItemSnapshot,
  type HostReasoningItem,
  type HostTextInput,
  type HostThreadSnapshot,
  type HostToolExecutionItem,
  type HostTurnSnapshot,
  type HostUsage,
} from "@codexhost/harness-adapter";
import {
  harnessIdSchema,
  hostItemIdSchema,
  nativeCheckpointRefSchema,
  nativeSessionRefSchema,
  nativeTurnRefSchema,
  type HarnessId,
  type JsonObject,
  type NativeCheckpointRef,
  type NativeSessionRef,
  type NativeTurnRef,
} from "@codexhost/shared-contracts";

import { kimiModelRef } from "./models.js";
import { canonicalizeKimiToolName } from "./projection.js";
import { activeKimiWireRecords } from "./wire-history.js";

const kimiHarnessId: HarnessId = harnessIdSchema.parse("kimi-code");

export function createKimiNativeSessionRef(sessionId: string, cwd: string): NativeSessionRef {
  return nativeSessionRefSchema.parse({
    formatVersion: 1,
    harnessId: kimiHarnessId,
    nativeSessionId: sessionId,
    locator: { cwd },
  });
}

export function createKimiNativeTurnRef(sessionId: string, turnId: number | string): NativeTurnRef {
  return nativeTurnRefSchema.parse({
    formatVersion: 1,
    harnessId: kimiHarnessId,
    nativeSessionId: sessionId,
    nativeTurnKey: `turn:${turnId}`,
  });
}

export function createKimiNativeCheckpointRef(
  sessionId: string,
  turnId: number | string,
): NativeCheckpointRef {
  return nativeCheckpointRefSchema.parse({
    formatVersion: 1,
    harnessId: kimiHarnessId,
    nativeSessionId: sessionId,
    checkpointId: `turn:${turnId}`,
  });
}

export function getKimiCodeHome(
  homeDirectory?: string,
  environment: NodeJS.ProcessEnv = process.env,
): string {
  const explicit = environment.KIMI_CODE_HOME?.trim();
  if (explicit) return explicit;
  const home =
    homeDirectory?.trim() ||
    environment.HOME?.trim() ||
    environment.USERPROFILE?.trim() ||
    os.homedir();
  return path.join(home, ".kimi-code");
}

export interface KimiSessionIndexEntry {
  sessionId: string;
  sessionDir?: string;
  workDir?: string;
  deleted?: boolean;
}

export interface KimiStateJson {
  id: string;
  version: number;
  cwd: string;
  archived?: boolean;
  agents?: {
    main?: {
      homedir: string;
      type: string;
    };
  };
  lastTurnReason?: string;
  createdAt?: number;
  updatedAt?: number;
}

export async function locateKimiSession(
  sessionId: string,
  options: { homeDirectory?: string; kimiCodeHome?: string } = {},
): Promise<{
  sessionDir: string;
  mainHomeDir: string;
  state: KimiStateJson;
} | null> {
  const kimiHome = options.kimiCodeHome || getKimiCodeHome(options.homeDirectory);
  const indexFile = path.join(kimiHome, "session_index.jsonl");

  let content: string;
  try {
    content = await readFile(indexFile, "utf8");
  } catch {
    return null;
  }

  const lines = content.split("\n");
  let targetEntry: KimiSessionIndexEntry | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const entry = JSON.parse(trimmed) as KimiSessionIndexEntry;
      if (entry.sessionId === sessionId) {
        targetEntry = entry;
      }
    } catch {
      // Ignore malformed lines in index
    }
  }

  if (!targetEntry || targetEntry.deleted || !targetEntry.sessionDir) {
    return null;
  }

  const sessionDir = path.resolve(targetEntry.sessionDir);
  const normalizedKimiHome = path.resolve(kimiHome);
  const normHome =
    process.platform === "win32" ? normalizedKimiHome.toLowerCase() : normalizedKimiHome;
  const normSessionDir = process.platform === "win32" ? sessionDir.toLowerCase() : sessionDir;
  const relativeToHome = path.relative(normHome, normSessionDir);

  if (
    relativeToHome === "" ||
    relativeToHome === ".." ||
    relativeToHome.startsWith(`..${path.sep}`) ||
    path.isAbsolute(relativeToHome)
  ) {
    throw new Error(`Session directory ${sessionDir} is outside KIMI_CODE_HOME`);
  }

  let state: KimiStateJson;
  try {
    const stateContent = await readFile(path.join(sessionDir, "state.json"), "utf8");
    state = JSON.parse(stateContent) as KimiStateJson;
  } catch {
    return null;
  }

  if (state.id !== sessionId) {
    throw new Error(`State JSON session ID mismatch: expected ${sessionId}, found ${state.id}`);
  }

  const mainHomeDir = state.agents?.main?.homedir
    ? path.resolve(state.agents.main.homedir)
    : path.join(sessionDir, "agents", "main");

  return { sessionDir, mainHomeDir, state };
}

export type KimiWireStreamEvent =
  | { type: "text"; text: string }
  | { type: "thought"; text: string }
  | {
      type: "tool.call";
      toolCallId: string;
      name: string;
      args: unknown;
      display?: unknown;
    }
  | { type: "tool.result"; toolCallId: string; result: unknown };

/** Ordered, branch-filtered records of one native turn for live projection. */
export interface KimiWireTurnStream {
  turnId: number;
  autonomous: boolean;
  terminal: boolean;
  input: HostTextInput[];
  startedAtMs?: number;
  events: readonly KimiWireStreamEvent[];
}

export interface KimiNativeTurnBuilder {
  turnId: number;
  autonomous?: boolean;
  terminal?: boolean;
  promptId?: string;
  input: HostTextInput[];
  startedAtMs?: number;
  completedAtMs?: number;
  lastSeenTimeMs?: number;
  reason?: string;
  model?: string;
  contentParts: Array<{ text: string; thought?: boolean; uuid?: string; order: number }>;
  toolCalls: Map<
    string,
    {
      toolCallId: string;
      name: string;
      args: unknown;
      display?: unknown;
      result?: unknown;
      order: number;
    }
  >;
  streamEvents: KimiWireStreamEvent[];
  fileHistoryTracked: Map<string, { key: string | null; version: number }>;
  fileHistoryCheckpoint: Map<string, { key: string; version: number; size?: number }>;
}

function parseTurnId(raw: unknown): number | undefined {
  if (typeof raw === "number") {
    return Number.isSafeInteger(raw) && raw >= 0 ? raw : undefined;
  }
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (!/^\d+$/u.test(trimmed)) return undefined;
    const parsed = Number(trimmed);
    return Number.isSafeInteger(parsed) ? parsed : undefined;
  }
  return undefined;
}

function collectKimiWireTurns(wireContent: string): Map<number, KimiNativeTurnBuilder> {
  const turns = new Map<number, KimiNativeTurnBuilder>();
  let eventOrder = 0;

  const getOrCreateTurn = (turnId: number): KimiNativeTurnBuilder => {
    let turn = turns.get(turnId);
    if (!turn) {
      turn = {
        turnId,
        input: [],
        contentParts: [],
        toolCalls: new Map(),
        streamEvents: [],
        fileHistoryTracked: new Map(),
        fileHistoryCheckpoint: new Map(),
      };
      turns.set(turnId, turn);
    }
    return turn;
  };

  for (const record of activeKimiWireRecords(wireContent)) {
    const type = record.type;
    const agentId = record.agentId;
    if (agentId !== undefined && agentId !== "main") {
      continue; // Only process main agent events
    }

    if (typeof record.time === "number") {
      const rawTurnId = parseTurnId(record.turnId);
      const turn = rawTurnId === undefined ? undefined : turns.get(rawTurnId);
      if (turn) turn.lastSeenTimeMs = Math.max(turn.lastSeenTimeMs ?? 0, record.time);
    }

    if (type === "context.undone" && typeof record.fromTurnId === "number") {
      // The branch base can retain turn.prompt queued before its context
      // checkpoint. Kimi identifies these removed turns explicitly.
      for (const turnId of turns.keys()) {
        if (turnId >= record.fromTurnId) turns.delete(turnId);
      }
    } else if (type === "turn.prompt") {
      const turnId = typeof record.turnId === "number" ? record.turnId : 0;
      const turn = getOrCreateTurn(turnId);
      turn.autonomous = record.trigger === "notify";
      if (typeof record.promptId === "string") turn.promptId = record.promptId;
      if (typeof record.time === "number") turn.startedAtMs = record.time;

      // Both live observation and history consume this input. A task prompt can lack a trigger.
      const origin = record.origin as Record<string, unknown> | undefined;
      if (!turn.autonomous && origin?.kind !== "task" && Array.isArray(record.input)) {
        for (const item of record.input) {
          if (typeof item === "object" && item !== null) {
            const raw = item as Record<string, unknown>;
            if (raw.type === "text" && typeof raw.text === "string") {
              turn.input.push({ type: "text", text: raw.text });
            }
          }
        }
      }
    } else if (type === "agent.turn.started") {
      const turnId = typeof record.turnId === "number" ? record.turnId : 0;
      const turn = getOrCreateTurn(turnId);
      if (turn.startedAtMs === undefined && typeof record.time === "number") {
        turn.startedAtMs = record.time;
      }
    } else if (type === "turn.ended") {
      const turnId = typeof record.turnId === "number" ? record.turnId : 0;
      const turn = getOrCreateTurn(turnId);
      turn.terminal = true;
      if (typeof record.reason === "string") turn.reason = record.reason;
      if (typeof record.time === "number") turn.completedAtMs = record.time;
      if (
        typeof record.durationMs === "number" &&
        turn.startedAtMs !== undefined &&
        !turn.completedAtMs
      ) {
        turn.completedAtMs = turn.startedAtMs + record.durationMs;
      }
    } else if (type === "agent.turn.ended") {
      const turnId = typeof record.turnId === "number" ? record.turnId : 0;
      const turn = getOrCreateTurn(turnId);
      turn.terminal = true;
      if (turn.completedAtMs === undefined && typeof record.time === "number") {
        turn.completedAtMs = record.time;
      }
      if (
        record.outcome === "cancelled" ||
        record.outcome === "interrupted" ||
        record.outcome === "aborted"
      ) {
        turn.reason = "cancelled";
      } else if (record.outcome === "failed") {
        turn.reason = "failed";
      } else if (record.outcome === "done" && !turn.reason) {
        turn.reason = "completed";
      }
    } else if (type === "prompt.completed") {
      const promptTurn =
        typeof record.promptId === "string"
          ? Array.from(turns.values()).find((turn) => turn.promptId === record.promptId)
          : undefined;
      const turnId =
        typeof record.turnId === "number"
          ? record.turnId
          : (promptTurn?.turnId ??
            (typeof record.promptId === "string" ? undefined : Array.from(turns.keys()).pop()));
      if (turnId === undefined) continue;
      const turn = getOrCreateTurn(turnId);
      turn.terminal = true;
      if (turn.completedAtMs === undefined && typeof record.time === "number") {
        turn.completedAtMs = record.time;
      }
      if (
        record.reason === "cancelled" ||
        record.reason === "user_cancelled" ||
        record.reason === "aborted"
      ) {
        turn.reason = "cancelled";
      } else if (record.reason === "failed" || record.reason === "error") {
        turn.reason = "failed";
      } else if (record.reason === "completed" && !turn.reason) {
        turn.reason = "completed";
      }
    } else if (type === "turn.cancel") {
      const turnId =
        typeof record.turnId === "number" ? record.turnId : (Array.from(turns.keys()).pop() ?? 0);
      const turn = getOrCreateTurn(turnId);
      turn.reason = "cancelled";
      // "aborted" confirms the native loop stopped without always writing turn.ended;
      // a bare cancel request without that reason is not terminal evidence.
      if (record.reason === "aborted") {
        turn.terminal = true;
        if (turn.completedAtMs === undefined && typeof record.time === "number") {
          turn.completedAtMs = record.time;
        }
      }
    } else if (type === "turn.step.interrupted") {
      const turnId =
        typeof record.turnId === "number" ? record.turnId : (Array.from(turns.keys()).pop() ?? 0);
      const turn = getOrCreateTurn(turnId);
      if (record.reason === "error") {
        turn.reason = "failed";
      } else if (record.reason === "aborted") {
        turn.reason = "cancelled";
      }
    } else if (type === "usage.record") {
      const turnId =
        typeof record.turnId === "number" ? record.turnId : (Array.from(turns.keys()).pop() ?? 0);
      const turn = getOrCreateTurn(turnId);
      if (typeof record.model === "string") {
        turn.model = record.model;
      }
    } else if (type === "file_history.tracked") {
      const turnId = typeof record.turnId === "number" ? record.turnId : 0;
      const turn = getOrCreateTurn(turnId);
      const filePath = typeof record.path === "string" ? record.path : undefined;
      const entry = record.entry as Record<string, unknown> | undefined;
      if (filePath && entry) {
        turn.fileHistoryTracked.set(filePath, {
          key: typeof entry.key === "string" ? entry.key : null,
          version: typeof entry.version === "number" ? entry.version : 1,
        });
      }
    } else if (type === "file_history.checkpoint") {
      const turnId = typeof record.turnId === "number" ? record.turnId : 0;
      const turn = getOrCreateTurn(turnId);
      const entries = record.entries as Record<string, Record<string, unknown>> | undefined;
      if (entries) {
        for (const [filePath, entry] of Object.entries(entries)) {
          if (typeof entry?.key === "string") {
            turn.fileHistoryCheckpoint.set(filePath, {
              key: entry.key,
              version: typeof entry.version === "number" ? entry.version : 1,
              ...(typeof entry.size === "number" ? { size: entry.size } : {}),
            });
          }
        }
      }
    } else if (type === "context.append_loop_event") {
      const event = record.event as Record<string, unknown> | undefined;
      if (!event) continue;

      const eventType = event.type;
      const turnId = parseTurnId(event.turnId) ?? Array.from(turns.keys()).pop() ?? 0;
      const turn = getOrCreateTurn(turnId);

      if (eventType === "content.part") {
        const part = event.part as Record<string, unknown> | undefined;
        if (part) {
          const isThought = part.type === "thought" || part.type === "think";
          const text =
            typeof part.text === "string"
              ? part.text
              : typeof part.think === "string"
                ? part.think
                : typeof part.thought === "string"
                  ? part.thought
                  : "";
          if (text || isThought) {
            turn.contentParts.push({
              text: text || "思考中...",
              thought: isThought,
              ...(typeof event.uuid === "string" ? { uuid: event.uuid } : {}),
              order: eventOrder++,
            });
          }
          if (isThought) {
            if (text) turn.streamEvents.push({ type: "thought", text });
          } else if (text) {
            turn.streamEvents.push({ type: "text", text });
          }
        }
      } else if (eventType === "tool.call") {
        const toolCallId =
          typeof event.toolCallId === "string"
            ? event.toolCallId
            : (event.uuid as string) || "unknown";
        const name = typeof event.name === "string" ? event.name : "Tool";
        const args = event.args ?? {};
        const display = event.display;
        turn.toolCalls.set(toolCallId, {
          toolCallId,
          name,
          args,
          display,
          order: eventOrder++,
        });
        turn.streamEvents.push({
          type: "tool.call",
          toolCallId,
          name,
          args,
          ...(display !== undefined ? { display } : {}),
        });
      } else if (eventType === "tool.result") {
        const toolCallId = typeof event.toolCallId === "string" ? event.toolCallId : undefined;
        let call = toolCallId ? turn.toolCalls.get(toolCallId) : undefined;
        if (!call) {
          // Check by parentUuid
          const parentUuid = typeof event.parentUuid === "string" ? event.parentUuid : undefined;
          if (parentUuid) {
            for (const candidate of turn.toolCalls.values()) {
              if (candidate.toolCallId === parentUuid) {
                call = candidate;
                break;
              }
            }
          }
        }
        if (call) {
          call.result = event.result;
          turn.streamEvents.push({
            type: "tool.result",
            toolCallId: call.toolCallId,
            result: event.result,
          });
        }
      }
    }
  }
  return turns;
}

export function collectKimiWireTurnStreams(wireContent: string): KimiWireTurnStream[] {
  return Array.from(collectKimiWireTurns(wireContent).values(), (turn) => ({
    turnId: turn.turnId,
    autonomous: turn.autonomous === true,
    terminal: turn.terminal === true,
    input: turn.input.map((item) => ({ ...item })),
    ...(turn.startedAtMs !== undefined ? { startedAtMs: turn.startedAtMs } : {}),
    events: turn.streamEvents,
  }));
}

export async function parseKimiWireLog(
  wireContent: string,
  sessionId: string,
  mainHomeDir?: string,
  options: { autonomousOnly?: boolean; includePendingNotifications?: boolean } = {},
): Promise<HostTurnSnapshot[]> {
  const turns = collectKimiWireTurns(wireContent);

  const snapshots: HostTurnSnapshot[] = [];

  for (const [turnId, turn] of turns.entries()) {
    // Notification Turns can run after session/prompt returns. Historical unknown
    // outcomes are displayed as ended, so publish these only with native terminal evidence.
    if (turn.autonomous && !turn.terminal && !options.includePendingNotifications) continue;
    if (options.autonomousOnly && !turn.autonomous) continue;
    const items: HostItemSnapshot[] = [];
    const sourceToolItemIds: ReturnType<typeof hostItemIdSchema.parse>[] = [];

    // 1. Content and reasoning
    let currentThoughtText = "";
    let currentCommentaryText = "";
    let currentAgentText = "";

    const toolOrders = Array.from(turn.toolCalls.values()).map((c) => c.order);
    const maxToolOrder = toolOrders.length > 0 ? Math.max(...toolOrders) : -1;

    for (const part of turn.contentParts) {
      if (part.thought) {
        currentThoughtText += (currentThoughtText ? "\n" : "") + part.text;
      } else if (maxToolOrder >= 0 && part.order < maxToolOrder) {
        currentCommentaryText += (currentCommentaryText ? "\n" : "") + part.text;
      } else {
        currentAgentText += part.text;
      }
    }

    if (currentThoughtText) {
      const reasoningItem: HostReasoningItem = {
        type: "reasoning",
        itemId: hostItemIdSchema.parse(`item:${turnId}:reasoning`),
        text: currentThoughtText,
      };
      items.push({
        item: reasoningItem,
        outcome: { status: "succeeded" },
      });
    }

    if (currentCommentaryText) {
      const commentaryItem: HostAgentMessageItem = {
        type: "agentMessage",
        itemId: hostItemIdSchema.parse(`item:${turnId}:commentary`),
        text: currentCommentaryText,
        phase: "commentary",
      };
      items.push({
        item: commentaryItem,
        outcome: { status: "succeeded" },
      });
    }

    // 2. Tool calls
    for (const [toolCallId, call] of turn.toolCalls.entries()) {
      const itemId = hostItemIdSchema.parse(
        `item:${turnId}:tool:${toolCallId.replace(/[^A-Za-z0-9._~-]/g, "_")}`,
      );
      sourceToolItemIds.push(itemId);

      const canonicalName = canonicalizeKimiToolName(call.name, undefined, call.args);
      const isBash =
        canonicalName.toLowerCase() === "bash" ||
        canonicalName.toLowerCase() === "shell" ||
        canonicalName.toLowerCase() === "terminal";
      const resultObj =
        call.result && typeof call.result === "object"
          ? (call.result as Record<string, unknown>)
          : undefined;
      const outputText =
        resultObj?.output != null
          ? String(resultObj.output)
          : call.result != null
            ? JSON.stringify(call.result)
            : undefined;

      if (isBash) {
        const commandText =
          typeof (call.args as Record<string, unknown>)?.command === "string"
            ? String((call.args as Record<string, unknown>).command)
            : JSON.stringify(call.args);

        const commandItem: HostCommandExecutionItem = {
          type: "commandExecution",
          itemId,
          command: commandText,
          ...(outputText !== undefined ? { output: outputText } : {}),
        };
        items.push({
          item: commandItem,
          outcome: { status: "succeeded" },
        });
      } else {
        const toolItem: HostToolExecutionItem = {
          type: "toolExecution",
          itemId,
          toolName: canonicalName,
          arguments:
            call.args && typeof call.args === "object" && !Array.isArray(call.args)
              ? (call.args as JsonObject)
              : {},
          ...(outputText !== undefined
            ? { output: { content: [{ type: "text", text: outputText }] } }
            : {}),
        };
        items.push({
          item: toolItem,
          outcome: { status: "succeeded" },
        });
      }
    }

    // 3. Agent response (assistant message appears before fileChange diff card)
    if (currentAgentText) {
      const agentMessageItem: HostAgentMessageItem = {
        type: "agentMessage",
        itemId: hostItemIdSchema.parse(`item:${turnId}:agentMessage`),
        text: currentAgentText,
        ...(maxToolOrder >= 0 ? { phase: "final_answer" as const } : {}),
      };
      items.push({
        item: agentMessageItem,
        outcome: { status: "succeeded" },
      });
    }

    // 4. File changes
    if (mainHomeDir && (turn.fileHistoryCheckpoint.size > 0 || turn.fileHistoryTracked.size > 0)) {
      const changes: HostFileChange[] = [];
      const allPaths = new Set([
        ...turn.fileHistoryTracked.keys(),
        ...turn.fileHistoryCheckpoint.keys(),
      ]);

      for (const filePath of allPaths) {
        const tracked = turn.fileHistoryTracked.get(filePath);
        const checkpoint = turn.fileHistoryCheckpoint.get(filePath);

        let oldContent = "";
        let newContent = "";

        if (tracked?.key) {
          try {
            oldContent = await readFile(path.join(mainHomeDir, tracked.key), "utf8");
          } catch {
            oldContent = "";
          }
        }

        if (checkpoint?.key) {
          try {
            newContent = await readFile(path.join(mainHomeDir, checkpoint.key), "utf8");
          } catch {
            newContent = "";
          }
        }

        if (oldContent !== newContent) {
          const kind: "add" | "update" | "delete" =
            !tracked || tracked.key === null ? "add" : !checkpoint ? "delete" : "update";

          const patch = createTwoFilesPatch(filePath, filePath, oldContent, newContent, "", "");
          changes.push({
            path: filePath.replaceAll("\\", "/"),
            kind,
            unifiedDiff: patch,
          });
        }
      }

      if (changes.length > 0) {
        const fileChangeItem: HostFileChangeItem = {
          type: "fileChange",
          itemId: hostItemIdSchema.parse(`item:${turnId}:fileChanges`),
          changes,
          ...(sourceToolItemIds.length > 0 ? { sourceToolItemIds } : {}),
        };
        items.push({
          item: fileChangeItem,
          outcome: { status: "succeeded" },
        });
      }
    }

    // 5. Determine turn outcome
    let outcome: HistoricalTurnOutcome;
    if (turn.autonomous && !turn.terminal) {
      outcome = { status: "unknown", reason: "Kimi notification turn is still running" };
    } else if (turn.reason === "completed" || turn.reason === "done" || turn.reason === "success") {
      outcome = { status: "succeeded" };
    } else if (
      turn.reason === "cancelled" ||
      turn.reason === "user_cancelled" ||
      turn.reason === "aborted"
    ) {
      outcome = { status: "cancelled", reason: "Turn was cancelled" };
    } else if (turn.reason === "failed" || turn.reason === "error") {
      outcome = {
        status: "failed",
        error: {
          code: "nativeFailure",
          message: "Turn ended with native failure",
          retryable: false,
        },
      };
    } else {
      outcome = {
        status: "unknown",
        reason: turn.reason
          ? `Unrecognized native reason: ${turn.reason}`
          : "Missing turn.ended record",
      };
    }

    if (turn.startedAtMs !== undefined && turn.completedAtMs === undefined) {
      if (turn.lastSeenTimeMs !== undefined && turn.lastSeenTimeMs >= turn.startedAtMs) {
        turn.completedAtMs = turn.lastSeenTimeMs;
      } else {
        turn.completedAtMs = turn.startedAtMs;
      }
    }

    snapshots.push({
      nativeTurnRef: createKimiNativeTurnRef(sessionId, turnId),
      checkpoint: createKimiNativeCheckpointRef(sessionId, turnId),
      input: turn.input,
      items,
      outcome,
      ...(turn.model ? { model: kimiModelRef(turn.model) } : {}),
      ...(turn.startedAtMs !== undefined ? { startedAtMs: turn.startedAtMs } : {}),
      ...(turn.completedAtMs !== undefined ? { completedAtMs: turn.completedAtMs } : {}),
    });
  }

  return snapshots;
}

export async function readKimiSessionSnapshot(
  sessionId: string,
  options: {
    homeDirectory?: string;
    kimiCodeHome?: string;
    includePendingNotifications?: boolean;
  } = {},
): Promise<HostThreadSnapshot> {
  const located = await locateKimiSession(sessionId, options);
  if (!located) {
    throw new Error(`Kimi native session not found: ${sessionId}`);
  }

  const wirePath = path.join(located.mainHomeDir, "wire.jsonl");
  let wireContent = "";
  try {
    wireContent = await readFile(wirePath, "utf8");
  } catch (error) {
    throw new Error(
      `Failed to read Kimi native history ${wirePath}: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }

  const turns = await parseKimiWireLog(wireContent, sessionId, located.mainHomeDir, options);
  return { turns };
}

export function extractKimiUsageFromWireLog(
  wireContent: string,
  contextWindowTokens?: number,
): HostUsage | null {
  let inputTokens = 0;
  let outputTokens = 0;
  let cachedInputTokens = 0;
  let cacheWriteInputTokens = 0;
  let lastPromptTokens: number | undefined = undefined;
  let contextUsedTokens: number | undefined = undefined;
  let hasUsage = false;

  for (const record of activeKimiWireRecords(wireContent)) {
    const type = record.type;
    if (type === "usage.record" && typeof record.usage === "object" && record.usage !== null) {
      const u = record.usage as Record<string, unknown>;
      const recordInput = typeof u.inputOther === "number" ? u.inputOther : 0;
      const recordOutput = typeof u.output === "number" ? u.output : 0;
      const recordCacheRead = typeof u.inputCacheRead === "number" ? u.inputCacheRead : 0;
      const recordCacheWrite = typeof u.inputCacheCreation === "number" ? u.inputCacheCreation : 0;
      inputTokens += recordInput;
      outputTokens += recordOutput;
      cachedInputTokens += recordCacheRead;
      cacheWriteInputTokens += recordCacheWrite;
      const recordPromptTokens = recordInput + recordCacheRead + recordCacheWrite;
      if (recordPromptTokens > 0) lastPromptTokens = recordPromptTokens;
      hasUsage = true;
    }
    if (
      (type === "token_counting.turn_recorded" ||
        type === "token_counting.measured" ||
        type === "token_counting.truncated") &&
      typeof record.tokens === "number"
    ) {
      contextUsedTokens = record.tokens;
      hasUsage = true;
    }
  }

  if (!hasUsage) return null;

  const promptTokens = inputTokens + cachedInputTokens + cacheWriteInputTokens;
  const totalTokens = promptTokens + outputTokens;
  const windowTokens =
    contextWindowTokens && contextWindowTokens > 0 ? contextWindowTokens : 200_000;

  const effectiveUsedTokens = contextUsedTokens ?? lastPromptTokens;
  const contextUsagePercent =
    windowTokens && effectiveUsedTokens !== undefined && windowTokens > 0
      ? (effectiveUsedTokens / windowTokens) * 100
      : undefined;
  const cacheHitRatePercent =
    promptTokens > 0 && cachedInputTokens !== undefined
      ? (cachedInputTokens / promptTokens) * 100
      : undefined;

  return parseHostUsage({
    inputTokens,
    outputTokens,
    cachedInputTokens,
    cacheWriteInputTokens,
    totalTokens,
    ...(effectiveUsedTokens !== undefined
      ? { contextWindowTokens: windowTokens, contextUsedTokens: effectiveUsedTokens }
      : {}),
    ...(contextUsagePercent !== undefined ? { contextUsagePercent } : {}),
    ...(cacheHitRatePercent !== undefined ? { cacheHitRatePercent } : {}),
  });
}

export async function readKimiSessionUsage(
  sessionId: string,
  options: { homeDirectory?: string; kimiCodeHome?: string; contextWindowTokens?: number } = {},
): Promise<HostUsage | null> {
  const located = await locateKimiSession(sessionId, options);
  if (!located) return null;

  const wirePath = path.join(located.mainHomeDir, "wire.jsonl");
  try {
    const wireContent = await readFile(wirePath, "utf8");
    return extractKimiUsageFromWireLog(wireContent, options.contextWindowTokens);
  } catch {
    return null;
  }
}
