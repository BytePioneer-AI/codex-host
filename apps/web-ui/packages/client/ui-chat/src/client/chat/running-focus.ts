/**
 * Pure single-focus shimmer derivation for an active Chat transcript.
 * Guarantees at most one active shimmer focus across the entire conversation
 * (0 during streaming prose or stale/idle states) and determines when the
 * bottom fallback `RunningStatus` should yield.
 */
import type {
  ConversationGroupedView,
  GroupKey,
  GroupSnapshot,
  RenderEntry,
  TurnLocation,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { ChatNode } from "../contract/chat-nodes.ts";
import { isRunningTool } from "../contract/chat-nodes.ts";
import { hasAssistantReplyContent } from "../contract/assistant-content.ts";
import type { ProcessGroupData } from "../contract/process-groups.ts";
import type { ChatNodeStore, ToolCallBlock } from "../contract/snapshot.ts";
import type { ChatPresentationPolicy } from "../presentation-policy.ts";

/** Idle duration (ms) with no new streaming reply text before fallback `RunningStatus` takes over. */
export const STREAMING_REPLY_IDLE_MS = 1_500;

export type RunningFocusNodeKind =
  "reasoning" | "tool-call" | "command" | "manual-compaction" | "model-retry" | "ui-card";

export type RunningFocusTarget =
  | { readonly kind: "none" }
  | { readonly kind: "fallback"; readonly mode: "working" | "compacting" | "stale" }
  | {
      readonly kind: "group";
      readonly groupKey: GroupKey;
      readonly groupKind: "process" | "subagent";
    }
  | {
      readonly kind: "node";
      readonly nodeKey: string;
      readonly groupPart?: string | undefined;
      readonly callId?: string | undefined;
      readonly nodeKind: RunningFocusNodeKind;
    };

export interface DeriveRunningFocusInput {
  /** Session is actively running or has an unacknowledged non-queued submission. */
  readonly running: boolean;
  /** Host-observed automatic context compaction. */
  readonly compacting?: boolean | undefined;
  /** Connection or history status is unconfirmed. */
  readonly stale?: boolean | undefined;
  readonly entries: readonly RenderEntry[];
  readonly nodeStore: ChatNodeStore;
  readonly groupedView: ConversationGroupedView<"chat"> | undefined;
  readonly stepGrouping: ChatPresentationPolicy["stepGrouping"];
  /** Optional predicate identifying `ui-card` nodes currently fetching payload. */
  readonly isUiCardLoading?: ((cardId: string) => boolean) | undefined;
  /** True when streaming reply prose has stalled without new text past `STREAMING_REPLY_IDLE_MS`. */
  readonly replyIdle?: boolean | undefined;
}

export function sameRunningFocusTarget(
  left: RunningFocusTarget,
  right: RunningFocusTarget,
): boolean {
  if (left === right) return true;
  if (left.kind !== right.kind) return false;
  switch (left.kind) {
    case "none":
      return true;
    case "fallback":
      return right.kind === "fallback" && left.mode === right.mode;
    case "group":
      return (
        right.kind === "group" &&
        left.groupKey === right.groupKey &&
        left.groupKind === right.groupKind
      );
    case "node":
      return (
        right.kind === "node" &&
        left.nodeKey === right.nodeKey &&
        left.groupPart === right.groupPart &&
        left.callId === right.callId &&
        left.nodeKind === right.nodeKind
      );
  }
}

export function turnLocationOfNode(node: ChatNode | undefined): TurnLocation | undefined {
  const location = node?.location;
  return location?.kind === "turn" || location?.kind === "step" ? location.turn : undefined;
}

function groupTurnLocation(
  group: GroupSnapshot<ProcessGroupData>,
  nodeStore: ChatNodeStore,
): TurnLocation | undefined {
  const firstKey = group.members[0]?.key;
  if (firstKey === undefined) return undefined;
  return turnLocationOfNode(nodeStore.get(firstKey) as ChatNode | undefined);
}

interface RunningToolCandidate {
  readonly callId: string;
  readonly time: number;
  readonly visitOrder: number;
}

/**
 * Find the latest initiated running call in a ToolCallBlock tree using the same
 * traversal order as `processActivity` (highest `time`, ties broken by later visit).
 */
function findLatestRunningToolCall(
  root: ToolCallBlock,
  nextOrder: () => number,
): RunningToolCandidate | null {
  let best: RunningToolCandidate | null = null;
  const seen = new Set<string>();
  const visit = (tool: ToolCallBlock): void => {
    if (seen.has(tool.callId)) return;
    seen.add(tool.callId);
    const order = nextOrder();
    if (isRunningTool(tool)) {
      if (
        best === null ||
        tool.time > best.time ||
        (tool.time === best.time && order >= best.visitOrder)
      ) {
        best = { callId: tool.callId, time: tool.time, visitOrder: order };
      }
    }
    for (const child of tool.subCalls) visit(child);
  };
  visit(root);
  return best;
}

function isRunningReasoningNode(node: ChatNode, groupPart: string | undefined): boolean {
  if (node.kind !== "assistant-step" || node.data.status !== "running") return false;
  if (groupPart === "response") return false;
  const last = node.data.blocks.at(-1);
  return last?.kind === "reasoning" && last.text.trim() !== "";
}

function isStreamingReplyNode(node: ChatNode, groupPart: string | undefined): boolean {
  if (node.kind !== "assistant-step" || node.data.status !== "running") return false;
  if (groupPart === "reasoning") return false;
  if (node.data.hasOpenReplyBlock === false) return false;
  return hasAssistantReplyContent(node.data.blocks);
}

function replyNodeFingerprint(node: ChatNode<"assistant-step">): string {
  const parts: string[] = [];
  const blocks = node.data.blocks;
  for (let i = 0; i < blocks.length; i += 1) {
    const block = blocks[i]!;
    if (block.kind === "reasoning" || block.kind === "tool-call") continue;
    if (block.kind === "text") {
      parts.push(`${i}:t:${block.text.length}:${block.text.slice(-16)}`);
    } else {
      parts.push(`${i}:${block.kind}`);
    }
  }
  return `${node.key}=${parts.join(",")}`;
}

/**
 * Compute an O(blocks) fingerprint of actively streaming visible reply content
 * in the open Turn, or `null` when no streaming reply is active.
 */
export function streamingReplySignature(
  entries: readonly RenderEntry[],
  nodeStore: ChatNodeStore,
  groupedView: ConversationGroupedView<"chat"> | undefined,
  stepGrouping: ChatPresentationPolicy["stepGrouping"],
): string | null {
  const openTurn = findOpenTurnNumber(entries, nodeStore, groupedView);
  const isCollapsedMode = stepGrouping === "collapsed";
  const signatures: string[] = [];

  const collect = (node: ChatNode, groupPart: string | undefined): void => {
    if (isStreamingReplyNode(node, groupPart)) {
      signatures.push(replyNodeFingerprint(node as ChatNode<"assistant-step">));
    }
  };

  for (const entry of entries) {
    if (entry.kind === "node") {
      const node = nodeStore.get(entry.key) as ChatNode | undefined;
      if (node === undefined) continue;
      const turn = turnLocationOfNode(node);
      const inOpenTurn = openTurn !== undefined && turn?.turn === openTurn;
      if (!inOpenTurn && turn !== undefined) continue;
      collect(node, entry.groupPart);
      continue;
    }
    if (isCollapsedMode) continue;
    const group = groupedView?.groupSource(entry.key)?.getSnapshot();
    if (group === undefined || group.members.length === 0) continue;
    if (group.data.groupKind === "subagent") continue;
    const turn = groupTurnLocation(group, nodeStore);
    if (openTurn === undefined || turn?.turn !== openTurn) continue;
    for (const member of group.members) {
      const memberNode = nodeStore.get(member.key) as ChatNode | undefined;
      if (memberNode === undefined) continue;
      collect(memberNode, member.groupPart);
    }
  }

  return signatures.length === 0 ? null : signatures.join("|");
}

function isRunningCommandNode(node: ChatNode): boolean {
  if (node.kind === "command") return node.data.outcome === null;
  if (node.kind === "manual-compaction") return node.data.command.outcome === null;
  return false;
}

function commandTimeOf(node: ChatNode): number {
  if (node.kind === "command") return node.data.time;
  if (node.kind === "manual-compaction") return node.data.command.time;
  return 0;
}

function isActiveRetryNode(node: ChatNode): boolean {
  return node.kind === "model-retry" && node.data.current.retryState === "scheduled";
}

function isLoadingUiCardNode(
  node: ChatNode,
  isUiCardLoading: ((cardId: string) => boolean) | undefined,
): boolean {
  if (node.kind !== "ui-card" || isUiCardLoading === undefined) return false;
  const cardId = (node.data as { readonly cardId?: unknown }).cardId;
  return typeof cardId === "string" && isUiCardLoading(cardId);
}

function isActiveCollabStatus(status: unknown): boolean {
  return status === "running" || status === "inProgress" || status === "pendingInit";
}

function parseCollabRecordFromTool(root: ToolCallBlock): Record<string, unknown> | null {
  if ("kind" in root && root.kind === "tool-result") {
    for (const part of root.content) {
      if (part.type === "text" && part.text.startsWith("{")) {
        try {
          const parsed = JSON.parse(part.text) as unknown;
          if (
            typeof parsed === "object" &&
            parsed !== null &&
            (parsed as { type?: unknown }).type === "collabAgentToolCall"
          ) {
            return parsed as Record<string, unknown>;
          }
        } catch {
          // Ignore malformed payloads.
        }
      }
    }
  }
  const fromArgs = root.args.value("codexhostCollab");
  if (
    typeof fromArgs === "object" &&
    fromArgs !== null &&
    (fromArgs as { type?: unknown }).type === "collabAgentToolCall"
  ) {
    return fromArgs as Record<string, unknown>;
  }
  const rawArgs =
    "kind" in root && root.kind === "tool-result"
      ? root.call?.argsRaw
      : root.phase === "start"
        ? root.argsRaw
        : undefined;
  if (typeof rawArgs === "string" && rawArgs.includes("codexhostCollab")) {
    try {
      const parsed = JSON.parse(rawArgs) as { codexhostCollab?: unknown };
      if (
        typeof parsed.codexhostCollab === "object" &&
        parsed.codexhostCollab !== null &&
        (parsed.codexhostCollab as { type?: unknown }).type === "collabAgentToolCall"
      ) {
        return parsed.codexhostCollab as Record<string, unknown>;
      }
    } catch {
      // Ignore partial JSON while streaming.
    }
  }
  return null;
}

/**
 * Mirror `buildSubagentGroupModel`'s active check so `SubagentGroupRow` takes
 * focus only when at least one subagent operation or child remains active.
 */
function isActiveSubagentGroup(
  group: GroupSnapshot<ProcessGroupData>,
  nodeStore: ChatNodeStore,
): boolean {
  let anyInProgress = false;
  const latestStatusByReceiver = new Map<string, string>();
  for (const member of group.members) {
    const node = nodeStore.get(member.key) as ChatNode | undefined;
    if (node?.kind !== "tool-call") continue;
    if (isRunningTool(node.data.root)) return true;
    const collab = parseCollabRecordFromTool(node.data.root);
    if (collab === null) continue;
    if (isActiveCollabStatus(collab.status)) anyInProgress = true;
    const receivers = Array.isArray(collab.receiverThreadIds) ? collab.receiverThreadIds : [];
    const agentsStates =
      typeof collab.agentsStates === "object" && collab.agentsStates !== null
        ? (collab.agentsStates as Record<string, { readonly status?: unknown }>)
        : {};
    const ids = new Set<string>();
    for (const id of receivers) {
      if (typeof id === "string" && id !== "") ids.add(id);
    }
    for (const id of Object.keys(agentsStates)) {
      if (id !== "") ids.add(id);
    }
    for (const id of ids) {
      const raw =
        typeof agentsStates[id]?.status === "string"
          ? agentsStates[id].status
          : collab.tool === "closeAgent" && collab.status === "completed"
            ? "stopped"
            : typeof collab.status === "string"
              ? collab.status
              : "completed";
      latestStatusByReceiver.set(id, raw);
    }
  }
  if (anyInProgress) return true;
  for (const status of latestStatusByReceiver.values()) {
    if (isActiveCollabStatus(status)) return true;
  }
  return false;
}

/** Locate the active open Turn number in `entries`, if one exists. */
export function findOpenTurnNumber(
  entries: readonly RenderEntry[],
  nodeStore: ChatNodeStore,
  groupedView: ConversationGroupedView<"chat"> | undefined,
): number | undefined {
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const entry = entries[i]!;
    if (entry.kind === "node") {
      const turn = turnLocationOfNode(nodeStore.get(entry.key) as ChatNode | undefined);
      if (turn?.status === "open") return turn.turn;
    } else {
      const group = groupedView?.groupSource(entry.key)?.getSnapshot();
      if (group === undefined) continue;
      const turn = groupTurnLocation(group, nodeStore);
      if (turn?.status === "open") return turn.turn;
    }
  }
  return undefined;
}

/**
 * Filter `entries` down to the open Turn and any unscoped entries (e.g. transient
 * retries or UI cards) so per-delta focus checks never rescan closed historical Turns.
 */
export function selectActiveRunningEntries(
  entries: readonly RenderEntry[],
  nodeStore: ChatNodeStore,
  groupedView: ConversationGroupedView<"chat"> | undefined,
): { readonly openTurn: number | undefined; readonly activeEntries: readonly RenderEntry[] } {
  const openTurn = findOpenTurnNumber(entries, nodeStore, groupedView);
  const activeEntries: RenderEntry[] = [];
  for (const entry of entries) {
    if (entry.kind === "node") {
      const turn = turnLocationOfNode(nodeStore.get(entry.key) as ChatNode | undefined);
      if (turn === undefined || (openTurn !== undefined && turn.turn === openTurn)) {
        activeEntries.push(entry);
      }
      continue;
    }
    if (openTurn === undefined) continue;
    const group = groupedView?.groupSource(entry.key)?.getSnapshot();
    if (group === undefined) continue;
    const turn = groupTurnLocation(group, nodeStore);
    if (turn?.turn === openTurn) {
      activeEntries.push(entry);
    }
  }
  return { openTurn, activeEntries };
}

interface PrimaryCandidate {
  readonly target: Extract<RunningFocusTarget, { kind: "group" | "node" }>;
  readonly time: number;
  readonly order: number;
}

function preferPrimary(
  current: PrimaryCandidate | null,
  candidate: PrimaryCandidate,
): PrimaryCandidate {
  if (current === null) return candidate;
  if (candidate.time !== current.time) {
    return candidate.time > current.time ? candidate : current;
  }
  return candidate.order >= current.order ? candidate : current;
}

/**
 * Derive the single active shimmer focus target for the transcript.
 *
 * Priority order:
 * 1. `stale` (`statusUnconfirmed`) -> fallback static unconfirmed notice (0 shimmers)
 * 2. `compacting` (automatic) -> fallback compacting shimmer (unless a manual `/compact` row is already running)
 * 3. Active main process carrier in the open Turn:
 *    - Collapsed modes (`compact`/`standard`): active unclosed `ProcessGroupHeader` (or standalone running step)
 *    - Expanded modes (`detailed`/`verbose`): latest initiated running tool / running reasoning / running command
 * 4. Active `SubagentGroupRow` header (only when main steps are no longer running)
 * 5. Streaming visible Assistant prose -> `{ kind: "none" }` (0 shimmers, hide fallback)
 * 6. Transient `ModelRetryItem` or loading `UiCardShell`
 * 7. Fallback `RunningStatus` (`working`) when `running` is true; otherwise `{ kind: "none" }`
 */
export function deriveRunningFocus(input: DeriveRunningFocusInput): RunningFocusTarget {
  const { running, compacting, stale, entries, nodeStore, groupedView, stepGrouping } = input;

  if (running && stale) {
    return { kind: "fallback", mode: "stale" };
  }

  const openTurn = findOpenTurnNumber(entries, nodeStore, groupedView);
  const isCollapsedMode = stepGrouping === "collapsed";

  let orderCounter = 0;
  const nextOrder = (): number => ++orderCounter;

  let runningManualCompaction: PrimaryCandidate | null = null;
  let primary: PrimaryCandidate | null = null;
  let activeSubagentGroup: GroupKey | null = null;
  let hasStreamingReply = false;
  let transient: Extract<RunningFocusTarget, { kind: "node" }> | null = null;

  const inspectMemberNode = (
    node: ChatNode,
    groupPart: string | undefined,
    allowToolAndReasoning: boolean,
  ): void => {
    if (node.kind === "manual-compaction" && node.data.command.outcome === null) {
      const candidate: PrimaryCandidate = {
        target: {
          kind: "node",
          nodeKey: node.key,
          nodeKind: "manual-compaction",
        },
        time: commandTimeOf(node),
        order: nextOrder(),
      };
      runningManualCompaction = preferPrimary(runningManualCompaction, candidate);
      if (allowToolAndReasoning) primary = preferPrimary(primary, candidate);
      return;
    }

    if (allowToolAndReasoning) {
      if (node.kind === "tool-call") {
        const bestCall = findLatestRunningToolCall(node.data.root, nextOrder);
        if (bestCall !== null) {
          primary = preferPrimary(primary, {
            target: {
              kind: "node",
              nodeKey: node.key,
              callId: bestCall.callId,
              nodeKind: "tool-call",
            },
            time: bestCall.time,
            order: bestCall.visitOrder,
          });
        }
        return;
      }

      if (isRunningReasoningNode(node, groupPart)) {
        primary = preferPrimary(primary, {
          target: {
            kind: "node",
            nodeKey: node.key,
            ...(groupPart === undefined ? {} : { groupPart }),
            nodeKind: "reasoning",
          },
          time: node.data.time,
          order: nextOrder(),
        });
        return;
      }

      if (isRunningCommandNode(node)) {
        primary = preferPrimary(primary, {
          target: {
            kind: "node",
            nodeKey: node.key,
            nodeKind: "command",
          },
          time: commandTimeOf(node),
          order: nextOrder(),
        });
        return;
      }
    }

    if (isStreamingReplyNode(node, groupPart)) {
      hasStreamingReply = true;
      return;
    }

    if (isActiveRetryNode(node)) {
      transient = {
        kind: "node",
        nodeKey: node.key,
        nodeKind: "model-retry",
      };
      return;
    }

    if (isLoadingUiCardNode(node, input.isUiCardLoading)) {
      transient = {
        kind: "node",
        nodeKey: node.key,
        nodeKind: "ui-card",
      };
    }
  };

  for (const entry of entries) {
    if (entry.kind === "node") {
      const node = nodeStore.get(entry.key) as ChatNode | undefined;
      if (node === undefined) continue;
      const turn = turnLocationOfNode(node);
      const inOpenTurn = openTurn !== undefined && turn?.turn === openTurn;
      const unscoped = turn === undefined;
      if (!inOpenTurn && !unscoped) continue;
      inspectMemberNode(node, entry.groupPart, true);
      continue;
    }

    const group = groupedView?.groupSource(entry.key)?.getSnapshot();
    if (group === undefined || group.members.length === 0) continue;
    const turn = groupTurnLocation(group, nodeStore);
    if (openTurn === undefined || turn?.turn !== openTurn) continue;

    if (group.data.groupKind === "subagent") {
      if (isActiveSubagentGroup(group, nodeStore)) {
        activeSubagentGroup = group.key;
      }
      continue;
    }

    if (isCollapsedMode) {
      if (!group.data.closed) {
        // Compute a representative timestamp from the latest active member so
        // an unclosed group header compares cleanly with any top-level running node.
        let latestTime = 0;
        for (const member of group.members) {
          const memberNode = nodeStore.get(member.key) as ChatNode | undefined;
          if (memberNode === undefined) continue;
          if (memberNode.kind === "manual-compaction" && memberNode.data.command.outcome === null) {
            runningManualCompaction = preferPrimary(runningManualCompaction, {
              target: { kind: "group", groupKey: group.key, groupKind: "process" },
              time: commandTimeOf(memberNode),
              order: nextOrder(),
            });
          }
          if (memberNode.kind === "tool-call") {
            const runningCall = findLatestRunningToolCall(memberNode.data.root, nextOrder);
            if (runningCall !== null && runningCall.time > latestTime) {
              latestTime = runningCall.time;
            }
          } else if (memberNode.kind === "assistant-step") {
            latestTime = Math.max(latestTime, memberNode.data.time);
          } else if (memberNode.kind === "command") {
            latestTime = Math.max(latestTime, memberNode.data.time);
          }
        }
        primary = preferPrimary(primary, {
          target: { kind: "group", groupKey: group.key, groupKind: "process" },
          time: latestTime,
          order: nextOrder(),
        });
      }
      continue;
    }

    // Expanded modes (`detailed` / `verbose`): ProcessGroupHeader is hidden,
    // so member rows compete directly for the single shimmer focus.
    for (const member of group.members) {
      const memberNode = nodeStore.get(member.key) as ChatNode | undefined;
      if (memberNode === undefined) continue;
      inspectMemberNode(memberNode, member.groupPart, true);
    }
  }

  if (running && compacting) {
    if (runningManualCompaction !== null) {
      return runningManualCompaction.target;
    }
    return { kind: "fallback", mode: "compacting" };
  }

  if (primary !== null) {
    return primary.target;
  }

  if (activeSubagentGroup !== null) {
    return { kind: "group", groupKey: activeSubagentGroup, groupKind: "subagent" };
  }

  if (hasStreamingReply && !input.replyIdle) {
    return { kind: "none" };
  }

  if (transient !== null) {
    return transient;
  }

  if (running) {
    return { kind: "fallback", mode: "working" };
  }

  return { kind: "none" };
}
