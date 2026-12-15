import { describe, expect, it } from "vitest";
import {
  parseRelatedThreadAddress,
  RELATED_THREAD_TAB_KIND,
  relatedThreadAddress,
  relatedThreadTabKindFor,
  SIDE_CHAT_TAB_KIND,
} from "../src/client/related-threads/related-threads-address.ts";

describe("related-threads right-sidebar resource addressing", () => {
  it("round-trips subagent and sidechat resource addresses", () => {
    const subagent = {
      hostId: "local",
      parentId: "parent-123",
      childId: "child/456?x=1",
      kind: "subagent" as const,
    };
    const encodedSub = relatedThreadAddress(subagent);
    expect(encodedSub.startsWith("dsh-resource://related-thread/subagent/")).toBe(true);
    expect(parseRelatedThreadAddress(encodedSub)).toEqual(subagent);

    const sidechat = {
      hostId: "local",
      parentId: "parent-123",
      childId: "side-789",
      kind: "sidechat" as const,
    };
    const encodedSide = relatedThreadAddress(sidechat);
    expect(encodedSide.startsWith("dsh-resource://related-thread/sidechat/")).toBe(true);
    expect(parseRelatedThreadAddress(encodedSide)).toEqual(sidechat);
  });

  it("rejects malformed, wrong-kind, missing-parent, or self-referential addresses", () => {
    expect(parseRelatedThreadAddress("not-a-url")).toBeUndefined();
    expect(
      parseRelatedThreadAddress("dsh-resource://subagentchat/session/c1?parent=p1"),
    ).toBeUndefined();
    expect(
      parseRelatedThreadAddress("dsh-resource://related-thread/unknown/c1?parent=p1&host=local"),
    ).toBeUndefined();
    expect(
      parseRelatedThreadAddress("dsh-resource://related-thread/subagent/c1?host=local"),
    ).toBeUndefined();
    expect(
      parseRelatedThreadAddress("dsh-resource://related-thread/subagent/c1?parent=p1"),
    ).toBeUndefined();
    expect(
      parseRelatedThreadAddress(
        "dsh-resource://related-thread/sidechat/same?parent=same&host=local",
      ),
    ).toBeUndefined();
  });

  it("maps subagent and sidechat kinds to separate top-level right-sidebar tabs", () => {
    expect(relatedThreadTabKindFor("subagent")).toBe(RELATED_THREAD_TAB_KIND);
    expect(relatedThreadTabKindFor("sidechat")).toBe(SIDE_CHAT_TAB_KIND);
    expect(SIDE_CHAT_TAB_KIND).not.toBe(RELATED_THREAD_TAB_KIND);
  });
});
