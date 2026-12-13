// @vitest-environment jsdom
import { describe, expect, it } from "vitest";
import { searchChatMessages, searchMessageRanges } from "../src/client/chat/chat-search.ts";
import type { ChatSnapshot } from "../src/client/contract/snapshot.ts";
import { formatThreadWatchNotice } from "@codexhost/shared-contracts";

function snapshotFor(text: string): ChatSnapshot {
  const node = {
    kind: "user",
    visibility: "visible",
    location: { kind: "turn", turn: { turn: 1 } },
    data: { content: [{ type: "text", text }] },
  };
  return { order: ["one"], nodes: new Map([["one", node]]) } as unknown as ChatSnapshot;
}

it("excludes thread watch notice protocol text", () => {
  const notice = formatThreadWatchNotice([
    { threadId: "demo-thread", label: "review", outcome: "completed" },
  ]);
  expect(searchChatMessages(snapshotFor(notice), "demo-thread")).toHaveLength(0);
});

it("searches displayed question replies instead of their JSON wrapper", () => {
  const entry = {
    questionItemId: JSON.stringify(["request_user_input_async", "demo", 0]),
    question: "Which?",
    answer: "第一行\n第二行",
  };
  const text = `<send_user_message_question_reply>${JSON.stringify([entry])}</send_user_message_question_reply>`;
  expect(searchChatMessages(snapshotFor(text), "第一行 第二行")).toHaveLength(1);
  expect(searchChatMessages(snapshotFor(text), "questionItemId")).toHaveLength(0);
});

it("maps searches across question and answer boundaries to visible text", () => {
  const row = document.createElement("div");
  row.innerHTML =
    "<div data-chat-search-text><div data-chat-search-block>Which?</div><span data-chat-search-block>第一行\n第二行</span></div>";
  expect(searchMessageRanges(row, "Which? 第一行")).toHaveLength(1);
});

describe("group message search", () => {
  it.each([
    ["src/app.ts", 1],
    ["Alice", 1],
    ["m-alice", 0],
  ])("matches displayed group text for %s", (query, count) => {
    const text =
      '<codexhost_group room="Demo"><messages><msg from="user">@src/app.ts [@Alice](group-member://m-alice)</msg></messages></codexhost_group>';
    const node = {
      kind: "user",
      visibility: "visible",
      location: { kind: "turn", turn: { turn: 1 } },
      data: { content: [{ type: "text", text }] },
    };
    const snapshot = { order: ["one"], nodes: new Map([["one", node]]) } as unknown as ChatSnapshot;
    expect(searchChatMessages(snapshot, query)).toHaveLength(count);
  });
});
