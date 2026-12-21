import { describe, expect, it, vi } from "vitest";
import { modelCatalog } from "../src/models.js";
import { history } from "../src/history.js";
import { snapshotSchema } from "../src/protocol.js";
import { readHistory } from "../src/read-history.js";
import { CliTransport } from "../src/transport.js";

const snapshot = snapshotSchema.parse({
  protocol: { name: "ZCode Protocol", version: 1 },
  session: {
    sessionId: "parent",
    workspace: { workspacePath: "/fixture", workspaceKey: "/fixture" },
    title: "Fixture",
    status: "idle",
    mode: "build",
    sessionKind: "interactive",
    createdAt: 1,
    updatedAt: 2,
  },
  settings: {
    model: { current: { providerId: "fixture", modelId: "model" }, available: [] },
    thoughtLevel: { enabled: false, available: [] },
    mode: { current: "build" },
  },
  projection: { status: "idle", contextUsed: 0, contextWindow: 100 },
  runtime: {},
  messages: [
    {
      info: { messageId: "user", sessionId: "parent", role: "user", time: { created: 1 } },
      parts: [],
    },
    {
      info: {
        messageId: "assistant",
        sessionId: "parent",
        role: "assistant",
        time: { created: 1, completed: 2 },
        finish: "stop",
      },
      parts: ["first", "last"].map((id) => ({
        partId: id,
        callId: id,
        messageId: "assistant",
        sessionId: "parent",
        type: "tool",
        tool: "Agent",
        state: { status: "completed", input: { description: id }, output: "Done" },
      })),
    },
  ],
});

const { index } = modelCatalog(snapshot.settings);

// History reads never ask for Start Plan headers.
const noVerifier = (): never => {
  throw new Error("unexpected verification");
};

describe("ZCode subagent history", () => {
  it.each([true, false])(
    "keeps a notification continuation separate with visibility metadata=%s",
    (markedHidden) => {
      const data = snapshotSchema.parse({
        ...snapshot,
        messages: [
          ...snapshot.messages,
          {
            info: {
              messageId: "notification",
              sessionId: "parent",
              role: "user",
              time: { created: 3 },
              synthetic: true,
              ...(markedHidden ? { visibility: "model-only" } : {}),
              semantics: {
                kind: "background_notification",
                ...(markedHidden ? { transcriptVisibility: "hidden" } : {}),
              },
            },
            parts: [
              {
                partId: "notice",
                messageId: "notification",
                sessionId: "parent",
                type: "text",
                text: "<task-notification>",
              },
            ],
          },
          {
            info: {
              messageId: "reply",
              sessionId: "parent",
              role: "assistant",
              time: { created: 4, completed: 5 },
              finish: "stop",
            },
            parts: [
              {
                partId: "response",
                messageId: "reply",
                sessionId: "parent",
                type: "text",
                text: "Finished",
              },
            ],
          },
        ],
      });
      const turns = history(data).turns;
      expect(turns).toHaveLength(2);
      expect(turns[1]).toMatchObject({
        nativeTurnRef: { nativeTurnKey: "notification" },
        input: [],
        items: [{ item: { type: "agentMessage", text: "Finished" } }],
        outcome: { status: "succeeded" },
      });
    },
  );
  it("restores child links from every native page", async () => {
    const transport = new CliTransport({ cwd: "/fixture", environment: {}, verifier: noVerifier });
    const request = vi
      .spyOn(transport, "request")
      .mockResolvedValueOnce({
        running: [],
        ended: {
          items: [{ childSessionId: "one", toolCallId: "first", status: "success" }],
          nextCursor: "older",
        },
      })
      .mockResolvedValueOnce({
        running: [],
        ended: { items: [{ childSessionId: "two", toolCallId: "last", status: "success" }] },
      });
    const result = await readHistory(transport, snapshot, index);
    expect(request).toHaveBeenLastCalledWith("listSessionSubagents", {
      sessionId: "parent",
      endedLimit: 100,
      endedCursor: "older",
    });
    expect(
      result.turns
        .flatMap((turn) => turn.items)
        .flatMap(({ item }) =>
          item.type === "subagentDelegation"
            ? item.subagents.map((child) => child.nativeSubagentId)
            : [],
        ),
    ).toEqual(["one", "two"]);
  });
  it("rejects a repeated cursor instead of returning incomplete history", async () => {
    const transport = new CliTransport({ cwd: "/fixture", environment: {}, verifier: noVerifier });
    vi.spyOn(transport, "request").mockResolvedValue({ ended: { items: [], nextCursor: "same" } });
    await expect(readHistory(transport, snapshot, index)).rejects.toMatchObject({
      code: "protocolError",
    });
  });
});
