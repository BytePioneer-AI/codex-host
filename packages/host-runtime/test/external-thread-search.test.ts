import { describe, expect, it } from "vitest";

import type { JsonObject } from "@codexhost/protocol-core";

import { searchExternalThreadOccurrences } from "../src/external-thread-search.js";

describe("External Thread occurrence search", () => {
  it("searches only visible user and assistant text and returns UTF-16 match ranges", () => {
    const turns: JsonObject[] = [
      {
        id: "turn-1",
        items: [
          {
            id: "user-1",
            type: "userMessage",
            content: [{ type: "text", text: "needle needle" }],
          },
          { id: "reasoning-1", type: "reasoning", text: "needle" },
          { id: "tool-1", type: "commandExecution", aggregatedOutput: "needle" },
          { id: "assistant-1", type: "agentMessage", text: "😀 NEEDLE and needle" },
        ],
      },
    ];

    const result = searchExternalThreadOccurrences("thread-1", turns, { searchTerm: "needle" });
    const data = result.data as JsonObject[];

    expect(data.map((match) => match.itemId)).toEqual([
      "user-1",
      "user-1",
      "assistant-1",
      "assistant-1",
    ]);
    expect(data.map((match) => match.snippetMatchRange)).toEqual([
      { start: 0, end: 6 },
      { start: 7, end: 13 },
      { start: 3, end: 9 },
      { start: 14, end: 20 },
    ]);
    expect(result.nextCursor).toBeNull();
  });

  it("paginates repeated matches and escapes literal search terms", () => {
    const turns: JsonObject[] = [
      {
        id: "turn-1",
        items: [{ id: "assistant-1", type: "agentMessage", text: "c++ C++" }],
      },
    ];
    const first = searchExternalThreadOccurrences("thread-1", turns, {
      searchTerm: "c++",
      limit: 1,
    });

    expect(first.data).toHaveLength(1);
    expect(first.nextCursor).toEqual(expect.any(String));
    if (typeof first.nextCursor !== "string") {
      throw new Error("Expected search continuation");
    }

    const second = searchExternalThreadOccurrences("thread-1", turns, {
      searchTerm: "c++",
      cursor: first.nextCursor,
      limit: 1,
    });
    expect(second.data).toHaveLength(1);
    expect(second.nextCursor).toBeNull();
    expect(() =>
      searchExternalThreadOccurrences("thread-1", turns, {
        searchTerm: "other",
        cursor: first.nextCursor,
      }),
    ).toThrow("cursor is invalid for this search");
  });
});
