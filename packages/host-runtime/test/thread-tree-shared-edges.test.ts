import { expect, it } from "vitest";
import { ThreadTree } from "../src/thread-tree.js";

it("applies local pins and preserves shared delegation times in a listener with an empty store", async () => {
  const tree = new ThreadTree({ listDelegations: async () => [] }, async () => ["pinned"]);
  const shared = {
    parents: { child: "parent", pinned: "parent", hidden: "client:automation" },
    delegations: { child: { createdAtMs: 42 } },
  };
  expect(await tree.readWithDelegations(shared)).toEqual({
    parents: { child: "parent" },
    delegations: { child: { createdAtMs: 42 } },
  });
});
