import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it } from "vitest";
import { MappingStore } from "@codexhost/mapping-store";
import { harnessIdSchema, hostThreadIdSchema } from "@codexhost/shared-contracts";
import { ExternalThreadRepository } from "../src/external-thread-repository.js";
import { ThreadTree } from "../src/thread-tree.js";

const cleanup: Array<() => Promise<void>> = [];
afterEach(async () => {
  for (const close of cleanup.splice(0)) await close();
});
async function fixture() {
  const directory = await mkdtemp(join(tmpdir(), "host-tree-"));
  const store = new MappingStore({ directory });
  await store.initialize();
  cleanup.push(async () => {
    await store.close();
    await rm(directory, { recursive: true, force: true });
  });
  const harnessId = harnessIdSchema.parse("pi");
  const id = (value: string) => hostThreadIdSchema.parse(value);
  for (const [parent, child] of [
    ["a", "b"],
    ["b", "external"],
  ] as const) {
    await store.createDelegation({
      delegationId: id(`delegation-${child}`),
      childHostThreadId: id(child),
      parentHostThreadId: id(parent),
      sourceHarnessId: harnessId,
      targetHarnessId: harnessId,
      taskDigest: "b".repeat(64),
    });
  }
  const pins = new Set<string>();
  const tree = new ThreadTree(new ExternalThreadRepository(store), async () => [...pins]);
  return { store, tree, id, pins };
}

it("reads historical multilevel delegation without altering --parent results", async () => {
  const { store, tree, id } = await fixture();
  const delegatedToB = await store.listDelegations(id("b"));
  expect(await tree.read()).toEqual({ parents: { b: "a", external: "b" } });
  expect(await new ThreadTree(new ExternalThreadRepository(store), async () => []).read()).toEqual({
    parents: { b: "a", external: "b" },
  });
  expect(await store.listDelegations(id("b"))).toEqual(delegatedToB);
  expect(
    await tree.handle({ id: 1, method: "codexhost/thread/tree/read", params: {} }),
  ).toMatchObject({
    result: { parents: { b: "a", external: "b" } },
  });
});

it("keeps external client origins out of display parents without changing delegation records", async () => {
  const { store, tree, id } = await fixture();
  await store.createDelegation({
    delegationId: id("client-delegation"),
    parentHostThreadId: id("client:automation"),
    childHostThreadId: id("client-child"),
    sourceHarnessId: harnessIdSchema.parse("codex"),
    targetHarnessId: harnessIdSchema.parse("codex"),
    taskDigest: "c".repeat(64),
  });
  expect(await tree.read()).toEqual({ parents: { b: "a", external: "b" } });
  expect(await store.listDelegations(id("client:automation"))).toEqual([
    expect.objectContaining({ childHostThreadId: "client-child" }),
  ]);
});

it("reads client-origin-only delegations without requiring native pins", async () => {
  const { store, id } = await fixture();
  const repository = new ExternalThreadRepository(store);
  const record = (await repository.listDelegations())[0]!;
  const tree = new ThreadTree(
    {
      listDelegations: async () => [{ ...record, parentHostThreadId: id("client:local-cli") }],
    },
    async () => {
      throw new Error("Native pins must not be required for hidden delegations");
    },
  );
  expect(await tree.readWithDelegations()).toEqual({ parents: {}, delegations: {} });
});

it("promotes a pinned child with its descendants and restores delegation on unpin", async () => {
  const { tree, pins, store, id } = await fixture();
  const delegations = await store.listDelegations(id("a"));
  pins.add("b");
  expect(await tree.read()).toEqual({ parents: { external: "b" } });
  pins.add("external");
  expect(await tree.read()).toEqual({ parents: {} });
  pins.delete("b");
  expect(await tree.read()).toEqual({ parents: { b: "a" } });
  pins.clear();
  expect(await tree.read()).toEqual({ parents: { b: "a", external: "b" } });
  expect(await store.listDelegations(id("a"))).toEqual(delegations);
});

it("rejects invalid read parameters", async () => {
  const { tree } = await fixture();
  expect(
    await tree.handle({ id: 1, method: "codexhost/thread/tree/read", params: { extra: true } }),
  ).toMatchObject({ error: { data: { code: "INVALID_ARGUMENT" } } });
});

it("reads immutable delegation createdAtMs and skips invalid timestamps without dropping parents", async () => {
  const { store, tree, pins } = await fixture();
  const records = await store.listDelegations();
  const expectedByChild = Object.fromEntries(
    records.map((entry) => [entry.childHostThreadId, { createdAtMs: Date.parse(entry.createdAt) }]),
  );
  expect(await tree.readWithDelegations()).toEqual({
    parents: { b: "a", external: "b" },
    delegations: expectedByChild,
  });

  pins.add("b");
  expect(await tree.readWithDelegations()).toEqual({
    parents: { external: "b" },
    delegations: { external: expectedByChild.external },
  });
  pins.clear();

  const syntheticRepo = {
    listDelegations: async () => [
      {
        ...records[0]!,
        childHostThreadId: hostThreadIdSchema.parse("__proto__"),
        parentHostThreadId: hostThreadIdSchema.parse("root"),
        createdAt: "2026-11-30T10:00:00.250Z",
      },
      {
        ...records[0]!,
        childHostThreadId: hostThreadIdSchema.parse("invalid-date-child"),
        parentHostThreadId: hostThreadIdSchema.parse("root"),
        createdAt: "not-a-timestamp",
      },
      {
        ...records[0]!,
        childHostThreadId: hostThreadIdSchema.parse("pre-epoch-child"),
        parentHostThreadId: hostThreadIdSchema.parse("root"),
        createdAt: "1969-12-31T23:59:59.000Z",
      },
    ],
  };
  const fallbackTree = new ThreadTree(syntheticRepo, async () => []);
  expect(await fallbackTree.readWithDelegations()).toEqual({
    parents: {
      ["__proto__"]: "root",
      "invalid-date-child": "root",
      "pre-epoch-child": "root",
    },
    delegations: {
      ["__proto__"]: { createdAtMs: Date.parse("2026-11-30T10:00:00.250Z") },
    },
  });
});
