import { describe, expect, it } from "vitest";
import { searchChatMessages } from "../src/client/chat/chat-search.ts";
import type { ChatSnapshot } from "../src/client/contract/snapshot.ts";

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
