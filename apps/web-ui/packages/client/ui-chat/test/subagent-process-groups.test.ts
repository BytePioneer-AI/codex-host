import { describe, expect, it } from "vitest";
import { brandString } from "@deepseek-ai/dsh-brand";
import type {
  ConversationGroupInput,
  NodeKey,
  NodePosition,
  ToolArgs,
  TurnLocation,
} from "@deepseek-ai/dsh-client-ui-conversation/client";
import type { ChatConversationViewNode, ChatNode } from "../src/client/contract/chat-nodes.ts";
import { ProcessState } from "../src/client/conversation-nodes/process-groups.ts";

function makeToolArgs(values: Record<string, unknown> = {}): ToolArgs {
  return {
    isSealed: true,
    closed: () => true,
    has: (key: string) => key in values,
    complete: (key: string) => key in values,
    value: (key: string) => values[key],
    textPrefix: (key: string) =>
      typeof values[key] === "string" ? (values[key] as string) : undefined,
    stringExceeds: () => false,
  } as unknown as ToolArgs;
}

function makeToolNode(
  key: string,
  seq: number,
  turn: TurnLocation,
  name: string,
  collab?: Record<string, unknown>,
): ChatNode<"tool-call"> {
  const args = makeToolArgs(collab ? { codexhostCollab: collab } : {});
  return {
    target: "chat",
    key,
    kind: "tool-call",
    anchorSeq: seq,
    visibility: "visible",
    location: { kind: "turn", turn },
    data: {
      root: {
        kind: "tool-result",
        seq,
        time: 1000 + seq,
        callId: `call-${seq}`,
        name,
        args,
        call: { name, argsRaw: collab ? JSON.stringify({ codexhostCollab: collab }) : "{}" },
        callTime: 1000 + seq,
        content: collab ? [{ type: "text", text: JSON.stringify(collab) }] : [],
        isError: false,
        subCalls: [],
      },
    },
  } as unknown as ChatNode<"tool-call">;
}

function makeReplaceInput(
  nodes: readonly ChatConversationViewNode[],
  turn: TurnLocation,
): ConversationGroupInput<ChatConversationViewNode> {
  const order = nodes.map((n) => brandString<NodeKey>(n.key));
  const map = new Map(nodes.map((n) => [brandString<NodeKey>(n.key), n]));
  const positions = new Map<NodeKey, NodePosition>();
  order.forEach((key, index) => {
    positions.set(key, {
      index,
      turn: turn.turn,
      previous: index > 0 ? order[index - 1] : undefined,
      next: index + 1 < order.length ? order[index + 1] : undefined,
    });
  });
  return {
    kind: "replace",
    order,
    timeline: { turns: new Map([[turn.turn, turn]]) },
    readNode: (key) => map.get(key),
    readPosition: (key) => positions.get(key),
    readTurn: (t) => (t === turn.turn ? order : []),
  } as unknown as ConversationGroupInput<ChatConversationViewNode>;
}

describe("ProcessState subagent_collab isolation and empty-wait filtering", () => {
  it("isolates subagent_collab from ordinary tools, merges same-Turn collab calls, filters empty collab wait, and keeps shell wait", () => {
    const turn = { turn: 1, status: "closed" } as unknown as TurnLocation;
    const nodes = [
      makeToolNode("n-bash", 1, turn, "bash"),
      makeToolNode("n-spawn-1", 2, turn, "subagent_collab", {
        type: "collabAgentToolCall",
        itemId: "i1",
        tool: "spawnAgent",
        status: "completed",
        senderThreadId: "p1",
        receiverThreadIds: ["c1"],
        prompt: "Task 1",
        model: null,
        reasoningEffort: null,
        agentsStates: {},
      }),
      makeToolNode("n-empty-wait", 3, turn, "subagent_collab", {
        type: "collabAgentToolCall",
        itemId: "i2",
        tool: "wait",
        status: "completed",
        senderThreadId: "p1",
        receiverThreadIds: [],
        prompt: null,
        model: null,
        reasoningEffort: null,
        agentsStates: {},
      }),
      makeToolNode("n-spawn-2", 4, turn, "subagent_collab", {
        type: "collabAgentToolCall",
        itemId: "i3",
        tool: "spawnAgent",
        status: "completed",
        senderThreadId: "p1",
        receiverThreadIds: ["c2"],
        prompt: "Task 2",
        model: null,
        reasoningEffort: null,
        agentsStates: {},
      }),
      makeToolNode("n-shell-wait", 5, turn, "exec_command"),
    ];

    const state = new ProcessState();
    state.accept(makeReplaceInput(nodes, turn));
    const output = state.output();
    expect(output).not.toBeNull();
    expect(output!.groups.kind).toBe("replace");
    if (output!.groups.kind !== "replace") throw new Error("expected replace");

    const snapshots = output!.groups.snapshots;
    const subagentGroups = snapshots.filter((g) => g.data.groupKind === "subagent");
    const ordinaryGroups = snapshots.filter((g) => g.data.groupKind !== "subagent");

    expect(subagentGroups).toHaveLength(1);
    expect(subagentGroups[0]!.members.map((m) => m.key)).toEqual(["n-spawn-1", "n-spawn-2"]);
    expect(ordinaryGroups).toHaveLength(2);
    expect(ordinaryGroups[0]!.members.map((m) => m.key)).toEqual(["n-bash"]);
    expect(ordinaryGroups[1]!.members.map((m) => m.key)).toEqual(["n-shell-wait"]);
  });
});
