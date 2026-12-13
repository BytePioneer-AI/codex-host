import { describe, expect, it } from "vitest";
import type { ChatNode } from "../src/client/contract/chat-nodes.ts";
import type { ChatNodeStore } from "../src/client/contract/snapshot.ts";
import { ChatTurnProcessProjector } from "../src/client/conversation-nodes/turn-process-presentation.ts";

function control(turn: number, reason: string, answerStep: number | null = null, started = true) {
  return {
    key: String(turn),
    kind: "turn-process",
    visibility: "visible",
    location: {
      kind: "turn",
      turn: {
        turn,
        status: reason === "running" ? "open" : "closed",
        start: started ? { seq: turn * 10 } : undefined,
        end:
          reason === "running"
            ? undefined
            : { data: { reason: { kind: reason }, finalAssistantStep: answerStep } },
      },
    },
    data: {
      turn,
      controlAnchorSeq: turn * 10 + 1,
      processStartSeq: turn * 10 + 1,
      answerStep,
      answerSteps: answerStep === null ? [] : [answerStep],
    },
  } as unknown as ChatNode;
}

function fixture(next: ChatNode, input?: string) {
  const stopped = control(1, "aborted");
  const rows = new Map<string, ChatNode>([
    ["1", stopped],
    ["work", { ...stopped, kind: "tool-call", anchorSeq: 12 } as ChatNode],
    ["2", next],
  ]);
  if (input) rows.set("input", { ...next, kind: input } as ChatNode);
  const locations = {
    getTurn: (turn: number) =>
      turn === 1 ? ["1", "work"] : turn === 2 ? (input ? ["input", "2"] : ["2"]) : [],
    getStep: () => [],
  };
  const nodes = rows as unknown as ChatNodeStore;
  const projector = new ChatTurnProcessProjector();
  projector.replace([...rows.keys()], locations, nodes);
  return { projector, rows, locations, nodes, stopped };
}

describe("interrupted work in the chat transcript", () => {
  it("revisits the stopped process when an inputless continuation finishes, including on replay", () => {
    const { projector, rows, locations, nodes, stopped } = fixture(control(2, "running"));
    rows.set("2", control(2, "completed", 3));
    expect(projector.update(new Set([2]), locations, nodes).has(1)).toBe(true);
    expect(projector.get(stopped)).toMatchObject({ alwaysOpen: false, hasExternalProcess: true });
    const replay = fixture(control(2, "completed", 3));
    expect(replay.projector.get(replay.stopped)?.alwaysOpen).toBe(false);
  });

  it("waits for the start of a partially loaded continuation before folding", () => {
    const { projector, rows, locations, nodes, stopped } = fixture(
      control(2, "completed", 3, false),
    );
    expect(projector.get(stopped)?.alwaysOpen).toBe(true);
    rows.set("2", control(2, "completed", 3));
    projector.update(new Set([2]), locations, nodes);
    expect(projector.get(stopped)?.alwaysOpen).toBe(false);
  });

  it.each(["user", "steering", "turn-trigger"])(
    "keeps stopped work visible across %s input",
    (kind) => {
      const { projector, stopped } = fixture(control(2, "completed", 3), kind);
      expect(projector.get(stopped)?.alwaysOpen).toBe(true);
    },
  );

  it.each(["running", "error", "aborted", "completed"])(
    "keeps stopped work visible without a confirmed reply (%s)",
    (reason) => {
      const { projector, stopped } = fixture(control(2, reason));
      expect(projector.get(stopped)?.alwaysOpen).toBe(true);
    },
  );
});
