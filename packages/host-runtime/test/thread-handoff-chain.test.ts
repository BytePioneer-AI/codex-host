import { hostThreadIdSchema, type ThreadHandoffChainLink } from "@codexhost/shared-contracts";
import { expect, it } from "vitest";
import { buildThreadHandoffChain } from "../src/thread-handoff-chain.js";

function link(
  source: string,
  target: string,
  createdAtMs: number,
  kind: "handoff" | "return" = "handoff",
): ThreadHandoffChainLink {
  return {
    kind,
    sourceThreadId: hostThreadIdSchema.parse(source),
    targetThreadId: hostThreadIdSchema.parse(target),
    createdAtMs,
  };
}

it("selects the latest receipt, breaking time ties by persisted creation order", () => {
  const queried = hostThreadIdSchema.parse("origin");
  const links = [
    link("origin", "middle", 10),
    { ...link("middle", "last", 12), provider: "test-baton" },
    link("last", "origin", 12, "return"),
    link("origin", "middle", 11, "return"),
    link("other", "unrelated", 42),
  ];
  const chain = buildThreadHandoffChain(queried, links);
  expect(chain.headThreadId).toEqual(queried);
  expect(chain.threads).toEqual(
    expect.arrayContaining([
      { threadId: "origin", receivedAtMs: 12 },
      { threadId: "middle", receivedAtMs: 11 },
      { threadId: "last", receivedAtMs: 12 },
    ]),
  );
  expect(chain.links).toEqual(links.slice(0, 4));
  const singleton = hostThreadIdSchema.parse("singleton");
  expect(buildThreadHandoffChain(singleton, links)).toEqual({
    headThreadId: singleton,
    threads: [{ threadId: singleton }],
    links: [],
  });
});

it("retains the queried Thread and the actual head within the 32-member limit", () => {
  const links = Array.from({ length: 40 }, (_, n) => link(`thread-${n}`, `thread-${n + 1}`, n));
  const chain = buildThreadHandoffChain(hostThreadIdSchema.parse("thread-0"), links);
  const visible = new Set(chain.threads.map(({ threadId }) => String(threadId)));
  expect(visible.size).toBe(32);
  expect(visible.has("thread-0")).toBe(true);
  expect(chain.headThreadId).toBe("thread-40");
  expect(visible.has(chain.headThreadId)).toBe(true);
  expect(
    chain.links.every(
      ({ sourceThreadId, targetThreadId }) =>
        visible.has(sourceThreadId) && visible.has(targetThreadId),
    ),
  ).toBe(true);
});
