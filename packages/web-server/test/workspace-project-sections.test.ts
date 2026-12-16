import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { DataDir } from "../src/store.ts";
import { RpcRegistry, StreamRegistry, type StreamHandler } from "../src/transport.ts";
import { Workspaces, nativeProjectWorkspaceId, type ThreadSectionView } from "../src/workspaces.ts";

const sections = ["a", "b", "c"].map((id) => ({ id, name: id, threadIds: [id + "-thread"] }));
const projects = ["one", "two"].map((id) => ({ id, name: "Same", rootPaths: [] }));
const one = nativeProjectWorkspaceId("one");
const two = nativeProjectWorkspaceId("two");

function setup(root: string, nativeProjects = projects) {
  const workspaces = new Workspaces(new DataDir(root), root);
  workspaces.syncNativeProjects(nativeProjects, new Map([["conversation", "one"]]), {}, new Map());
  const rpc = new RpcRegistry();
  let follow!: StreamHandler;
  class Streams extends StreamRegistry {
    override register(name: string, callback: StreamHandler) {
      super.register(name, callback);
      if (name === "workspace/follow") follow = callback;
    }
  }
  workspaces.register(rpc, new Streams());
  return {
    workspaces,
    refresh: (placement: Record<string, string[]>, visible = sections) =>
      workspaces.setReferenceThreadSections(visible, nativeProjects, placement),
    move: (request: object) =>
      rpc.dispatch("workspace/moveWorkspaceToSection", { args: { request } }),
    follow: async () => {
      const snapshots: ThreadSectionView[][] = [];
      await follow(
        {},
        {
          id: "fixture",
          closed: false,
          end() {},
          onClose() {},
          fail(code, message) {
            throw new Error(code + " " + message);
          },
          push(frame) {
            const msg = frame as {
              type: string;
              value?: { threadSections: ThreadSectionView[] };
              threadSections?: ThreadSectionView[];
            };
            const sections = msg.value?.threadSections ?? msg.threadSections;
            if (sections) snapshots.push(sections);
          },
        },
      );
      return snapshots;
    },
  };
}

it("keeps a local project move across refresh and reconnect until its official membership changes", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "project-sections-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = setup(root);
  first.refresh({ a: ["one"], b: ["two"] });
  const frames = await first.follow();
  assert.deepEqual(await first.move({ workspaceId: one, sectionId: "b" }), {
    ok: true,
    value: { sectionId: "b" },
  });
  const moved = [sections[0], { ...sections[1], workspaceIds: [one, two] }, sections[2]];
  assert.deepEqual(frames.at(-1), moved);
  assert.deepEqual(first.workspaces.get(one)?.sessionIds, ["conversation"]);
  await first.move({ workspaceId: one, sectionId: "b" });
  first.refresh({ a: ["one"], b: ["two"] });
  assert.equal(frames.length, 2);
  const restarted = setup(root);
  restarted.refresh({ a: ["one"], b: ["two"] });
  const next = await restarted.follow();
  assert.deepEqual(next[0], moved);
  await restarted.move({ workspaceId: one, sectionId: null });
  assert.equal(
    next.at(-1)?.some((s) => s.workspaceIds?.includes(one)),
    false,
  );
  restarted.refresh({ c: ["one", "two"] });
  assert.deepEqual(next.at(-1)?.[2]?.workspaceIds, [one, two]);
  await restarted.move({ workspaceId: one, sectionId: "b" });
  restarted.refresh(
    { c: ["one", "two"] },
    sections.filter(({ id }) => id !== "b"),
  );
  assert.deepEqual(next.at(-1)?.[1]?.workspaceIds, [one, two]);
  restarted.refresh({ c: ["one", "two"] });
  assert.deepEqual(next.at(-1)?.[2]?.workspaceIds, [one, two]);
});

it("preserves the order of project placements saved before moves went to the front", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "project-section-legacy-order-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  new DataDir(root).writeJson("workspaces.json", {
    items: [],
    archivedSessionIds: [],
    pinnedSessionIds: [],
    projectSectionOverrides: { [one]: { official: "a", target: "b" } },
  });
  const { refresh, follow, move } = setup(root);
  refresh({ a: ["one"], b: ["two"] });
  const frames = await follow();
  assert.deepEqual(frames[0]?.[1]?.workspaceIds, [two, one]);
  await move({ workspaceId: one, sectionId: "b" });
  assert.equal(frames.length, 1);
});

it("persists custom section order independently of project placement and prepends later arrivals", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "project-section-order-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const three = nativeProjectWorkspaceId("three");
  const nativeProjects = [...projects, { id: "three", name: "Third", rootPaths: [] }];
  const official = { a: ["one", "two"], b: ["three"] };
  const first = setup(root, nativeProjects);
  first.refresh(official);
  const frames = await first.follow();
  const order = () => frames.at(-1)?.[0]?.workspaceIds;
  assert.equal(
    (await first.move({ workspaceId: one, sectionId: "a", beforeWorkspaceId: null })).ok,
    true,
  );
  assert.deepEqual(order(), [two, one]);
  for (const request of [
    { workspaceId: one, sectionId: "a", beforeWorkspaceId: three },
    { workspaceId: three, sectionId: "a", beforeWorkspaceId: two },
    { workspaceId: one, sectionId: null, beforeWorkspaceId: null },
  ])
    assert.equal((await first.move(request)).ok, false);
  assert.equal(frames.length, 2);
  assert.deepEqual(
    first.workspaces.list().map(({ workspaceId }) => workspaceId),
    [one, two, three],
  );

  first.refresh(official);
  const restarted = setup(root, nativeProjects);
  restarted.refresh(official);
  const afterRestart = await restarted.follow();
  assert.deepEqual(afterRestart[0]?.[0]?.workspaceIds, [two, one]);
  await restarted.move({ workspaceId: three, sectionId: "a" });
  assert.deepEqual(afterRestart.at(-1)?.[0]?.workspaceIds, [three, two, one]);
  await restarted.move({ workspaceId: one, sectionId: "b" });
  await restarted.move({ workspaceId: one, sectionId: "a" });
  assert.deepEqual(afterRestart.at(-1)?.[0]?.workspaceIds, [three, one, two]);
});

it("keeps project overrides and session reorders independent of the official project baseline", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "project-section-session-reorder-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { refresh, follow, move, workspaces } = setup(root);
  const official = { a: ["one"], b: ["two"], c: [] };
  const initial = sections.map((section) =>
    section.id === "b" ? { ...section, threadIds: ["b-thread", "extra-thread"] } : section,
  );
  refresh(official, initial);
  const frames = await follow();
  assert.equal((await move({ workspaceId: one, sectionId: "b" })).ok, true);
  assert.deepEqual(frames.at(-1), [
    initial[0],
    { ...initial[1], workspaceIds: [one, two] },
    initial[2],
  ]);

  const reordered = initial.map((section) =>
    section.id === "b" ? { ...section, threadIds: ["extra-thread", "b-thread"] } : section,
  );
  assert.equal(workspaces.applyThreadSectionMove(reordered, undefined, "extra-thread"), true);
  assert.deepEqual(frames.at(-1), [
    reordered[0],
    { ...reordered[1], workspaceIds: [one, two] },
    reordered[2],
  ]);

  assert.equal((await move({ workspaceId: two, sectionId: "a" })).ok, true);
  const bothMoved = [
    { ...reordered[0], workspaceIds: [two] },
    { ...reordered[1], workspaceIds: [one] },
    reordered[2],
  ];
  assert.deepEqual(frames.at(-1), bothMoved);
  refresh(official, reordered);
  assert.equal(frames.length, 4);
  assert.deepEqual((await follow())[0], bothMoved);

  refresh({ a: [], b: ["two"], c: ["one"] }, reordered);
  const changedBaseline = [
    { ...reordered[0], workspaceIds: [two] },
    reordered[1],
    { ...reordered[2], workspaceIds: [one] },
  ];
  assert.equal(frames.length, 5);
  assert.deepEqual(frames.at(-1), changedBaseline);
  assert.deepEqual((await follow())[0], changedBaseline);
});

it("rejects missing destinations and non-native workspaces, and never publishes an unsuccessful write", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "project-section-errors-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { refresh, follow, move, workspaces } = setup(root);
  refresh({ a: ["one"], b: [], c: [] });
  const frames = await follow();
  for (const request of [
    { workspaceId: one },
    { sectionId: "b" },
    { workspaceId: one, sectionId: "missing" },
    { workspaceId: "remote", sectionId: "b" },
  ])
    assert.equal((await move(request)).ok, false);
  const file = join(root, "workspaces.json");
  mkdirSync(file);
  assert.equal((await move({ workspaceId: one, sectionId: "b" })).ok, false);
  assert.equal(frames.length, 1);
  assert.deepEqual((await follow())[0], frames[0]);
  rmSync(file, { recursive: true });
  assert.equal((await move({ workspaceId: one, sectionId: "b" })).ok, true);
  assert.deepEqual(workspaces.get(one)?.sessionIds, ["conversation"]);
  await move({ workspaceId: two, sectionId: "c" });
  await move({ workspaceId: one, sectionId: "c" });
  assert.deepEqual(frames.at(-1)?.[2]?.workspaceIds, [one, two]);
});

it("keeps the last confirmed project section through partial Desktop reads", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "project-section-partial-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const original = setup(root);
  original.refresh({ a: ["one", "two"] });
  await original.move({ workspaceId: one, sectionId: "b" });
  const restarted = setup(root);
  const frames = await restarted.follow();
  const ownerOf = (id: string) => frames.at(-1)?.find((s) => s.workspaceIds?.includes(id))?.id;
  // The section list still exists. The local renderer's project list for A is unavailable.
  restarted.refresh({ b: [], c: [] });
  assert.equal(ownerOf(one), "b");
  await restarted.move({ workspaceId: one, sectionId: "c" });
  restarted.refresh({ a: ["one", "two"] });
  assert.equal(ownerOf(one), "c");
  restarted.refresh({ a: [] });
  assert.equal(ownerOf(one), undefined);
  // A positive placement in B supersedes A, even while A's own list is unavailable.
  restarted.refresh({ a: ["one", "two"] });
  await restarted.move({ workspaceId: one, sectionId: "c" });
  restarted.refresh({ b: ["one"] });
  assert.equal(ownerOf(one), "b");
  assert.equal(ownerOf(two), "a");
  await restarted.move({ workspaceId: two, sectionId: "c" });
  restarted.refresh({ b: ["one"] }, sections.slice(1));
  assert.equal(ownerOf(two), undefined);
});

it("allows moving a project into sections absent from Desktop renderer metadata", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "project-section-web-created-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = setup(root);
  // Sections created in CodexHost Web or Web-only setups have no Desktop renderer atom rows.
  first.refresh({});
  const frames = await first.follow();
  assert.deepEqual(await first.move({ workspaceId: one, sectionId: "b" }), {
    ok: true,
    value: { sectionId: "b" },
  });
  assert.deepEqual(frames.at(-1)?.[1]?.workspaceIds, [one]);
  const restarted = setup(root);
  restarted.refresh({});
  const next = await restarted.follow();
  assert.deepEqual(next[0]?.[1]?.workspaceIds, [one]);
  // If Desktop later places the project in an official section, CodexHost yields to Desktop.
  restarted.refresh({ a: ["one"], b: [], c: [] });
  assert.deepEqual(next.at(-1)?.[0]?.workspaceIds, [one]);
  assert.equal(next.at(-1)?.[1]?.workspaceIds, undefined);
});

it("moves, reorders, persists, and cleans up non-native local workspaces in sections without nativeWorkspaces", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "project-section-non-native-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dirOne = join(root, "alpha");
  const dirTwo = join(root, "beta");
  mkdirSync(dirOne);
  mkdirSync(dirTwo);

  const openNonNative = () => {
    const workspaces = new Workspaces(new DataDir(root), root);
    const rpc = new RpcRegistry();
    let follow!: StreamHandler;
    class Streams extends StreamRegistry {
      override register(name: string, callback: StreamHandler) {
        super.register(name, callback);
        if (name === "workspace/follow") follow = callback;
      }
    }
    workspaces.register(rpc, new Streams());
    return {
      workspaces,
      rpc,
      move: (request: object) =>
        rpc.dispatch("workspace/moveWorkspaceToSection", { args: { request } }),
      remove: (workspaceId: string) =>
        rpc.dispatch("workspace/delete", { args: { request: { workspaceId } } }),
      follow: async () => {
        const snapshots: ThreadSectionView[][] = [];
        await follow(
          {},
          {
            id: "fixture",
            closed: false,
            end() {},
            onClose() {},
            fail(code, message) {
              throw new Error(code + " " + message);
            },
            push(frame) {
              const msg = frame as {
                type: string;
                value?: { threadSections: ThreadSectionView[] };
                threadSections?: ThreadSectionView[];
              };
              const list = msg.value?.threadSections ?? msg.threadSections;
              if (list) snapshots.push(list);
            },
          },
        );
        return snapshots;
      },
    };
  };

  const first = openNonNative();
  const wsOne = first.workspaces.create(dirOne).workspace.workspaceId;
  const wsTwo = first.workspaces.create(dirTwo).workspace.workspaceId;
  first.workspaces.setReferenceThreadSections(sections, [], {}, true);
  const frames = await first.follow();

  // Remote or unknown workspaces are still rejected.
  assert.equal((await first.move({ workspaceId: "remote", sectionId: "b" })).ok, false);

  // Move both local workspaces into section "b" and reorder them.
  assert.deepEqual(await first.move({ workspaceId: wsOne, sectionId: "b" }), {
    ok: true,
    value: { sectionId: "b" },
  });
  assert.deepEqual(await first.move({ workspaceId: wsTwo, sectionId: "b" }), {
    ok: true,
    value: { sectionId: "b" },
  });
  assert.deepEqual(frames.at(-1)?.[1]?.workspaceIds, [wsTwo, wsOne]);
  assert.deepEqual(
    await first.move({ workspaceId: wsTwo, sectionId: "b", beforeWorkspaceId: null }),
    { ok: true, value: { sectionId: "b" } },
  );
  assert.deepEqual(frames.at(-1)?.[1]?.workspaceIds, [wsOne, wsTwo]);

  // Persists across restart without nativeWorkspaces.
  const restarted = openNonNative();
  restarted.workspaces.setReferenceThreadSections(sections, [], {}, true);
  const next = await restarted.follow();
  assert.deepEqual(next[0]?.[1]?.workspaceIds, [wsOne, wsTwo]);

  // Deleting a local workspace removes it from persisted section overrides and order.
  assert.deepEqual(await restarted.remove(wsOne), { ok: true, value: { deleted: true } });
  assert.deepEqual(next.at(-1)?.[1]?.workspaceIds, [wsTwo]);
  const afterDelete = openNonNative();
  afterDelete.workspaces.setReferenceThreadSections(sections, [], {}, true);
  const finalFrames = await afterDelete.follow();
  assert.deepEqual(finalFrames[0]?.[1]?.workspaceIds, [wsTwo]);
});

it("preserves persisted workspace section overrides during degraded official outages and prunes only on explicit delete", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "project-section-degraded-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const localOnly = [{ id: "local-only", name: "Local Only", threadIds: [] }];

  const first = setup(root);
  first.refresh({ a: ["one"], b: ["two"] });
  await first.move({ workspaceId: one, sectionId: "b" });
  await first.move({ workspaceId: two, sectionId: "c" });

  // Degraded Host list (officialUnavailable = true) omits official sections a/b/c: must NOT delete overrides.
  first.workspaces.setReferenceThreadSections(localOnly, [], {}, true, true);
  // Explicit deletion of local-only prunes only local-only, never official overrides.
  first.workspaces.pruneDeletedSection("local-only");

  // Restart in non-native mode (without syncNativeProjects) and refresh with only local sections.
  const nonNative = new Workspaces(new DataDir(root), root);
  nonNative.setReferenceThreadSections(localOnly, [], {}, true, true);

  // Official Codex recovers: native overrides for one and two are still intact.
  const recovered = setup(root);
  recovered.refresh({ a: ["one"], b: ["two"] });
  const frames = await recovered.follow();
  assert.deepEqual(frames[0]?.[1]?.workspaceIds, [one]);
  assert.deepEqual(frames[0]?.[2]?.workspaceIds, [two]);
});

it("migrates matching non-native workspace section placement when switching to native project mode and preserves unmatched local overrides", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "project-section-mode-switch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dirAlpha = join(root, "alpha");
  const dirBeta = join(root, "beta");
  mkdirSync(dirAlpha);
  mkdirSync(dirBeta);

  const open = () => {
    const workspaces = new Workspaces(new DataDir(root), root);
    const rpc = new RpcRegistry();
    let follow!: StreamHandler;
    class Streams extends StreamRegistry {
      override register(name: string, callback: StreamHandler) {
        super.register(name, callback);
        if (name === "workspace/follow") follow = callback;
      }
    }
    workspaces.register(rpc, new Streams());
    return {
      workspaces,
      move: (request: object) =>
        rpc.dispatch("workspace/moveWorkspaceToSection", { args: { request } }),
      follow: async () => {
        const snapshots: ThreadSectionView[][] = [];
        await follow(
          {},
          {
            id: "fixture",
            closed: false,
            end() {},
            onClose() {},
            fail(code, message) {
              throw new Error(code + " " + message);
            },
            push(frame) {
              const msg = frame as {
                type: string;
                value?: { threadSections: ThreadSectionView[] };
                threadSections?: ThreadSectionView[];
              };
              const list = msg.value?.threadSections ?? msg.threadSections;
              if (list) snapshots.push(list);
            },
          },
        );
        return snapshots;
      },
    };
  };

  // Start without official Codex: place both local workspaces into section "b".
  const nonNative = open();
  const wsAlpha = nonNative.workspaces.create(dirAlpha).workspace.workspaceId;
  const wsBeta = nonNative.workspaces.create(dirBeta).workspace.workspaceId;
  nonNative.workspaces.setReferenceThreadSections(sections, [], {}, true, true);
  assert.equal((await nonNative.move({ workspaceId: wsAlpha, sectionId: "b" })).ok, true);
  assert.equal((await nonNative.move({ workspaceId: wsBeta, sectionId: "b" })).ok, true);

  // Official Codex becomes available with a native project owning dirAlpha (dirBeta is not native).
  const nativeProjects = [{ id: "proj-alpha", name: "Alpha", rootPaths: [dirAlpha] }];
  const nativeAlpha = nativeProjectWorkspaceId("proj-alpha");
  const nativeMode = open();
  nativeMode.workspaces.syncNativeProjects(nativeProjects, new Map(), {}, new Map());
  nativeMode.workspaces.setReferenceThreadSections(sections, nativeProjects, {}, true, false);
  const nativeFrames = await nativeMode.follow();
  assert.deepEqual(nativeFrames[0]?.[1]?.workspaceIds, [nativeAlpha]);

  // If official Codex is later unavailable again, unmatched local workspace wsBeta still keeps its placement.
  const backToNonNative = open();
  backToNonNative.workspaces.setReferenceThreadSections(sections, [], {}, true, true);
  const restoredFrames = await backToNonNative.follow();
  assert.deepEqual(restoredFrames[0]?.[1]?.workspaceIds, [wsBeta]);
});

it("follows native root ownership precedence when migrating a shared folder across multi-root and single-root projects", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "project-section-shared-root-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dirFoo = join(root, "foo");
  const dirBar = join(root, "bar");
  mkdirSync(dirFoo);
  mkdirSync(dirBar);

  // Place non-native local workspace for dirFoo into section "b".
  const nonNative = new Workspaces(new DataDir(root), root);
  const nonNativeRpc = new RpcRegistry();
  nonNative.register(nonNativeRpc, new StreamRegistry());
  const wsFoo = nonNative.create(dirFoo).workspace.workspaceId;
  nonNative.setReferenceThreadSections(sections, [], {}, true, true);
  assert.equal(
    (
      await nonNativeRpc.dispatch("workspace/moveWorkspaceToSection", {
        args: { request: { workspaceId: wsFoo, sectionId: "b" } },
      })
    ).ok,
    true,
  );

  // Multi-root project A ([foo, bar]) appears before single-root project B ([foo]).
  // Authoritative root ownership (byPath / nativeProjectRootOwners) prefers single-root B for foo.
  const nativeProjects = [
    { id: "proj-multi", name: "Multi", rootPaths: [dirFoo, dirBar] },
    { id: "proj-single", name: "Single", rootPaths: [dirFoo] },
  ];
  const nativeSingle = nativeProjectWorkspaceId("proj-single");
  const nativeMulti = nativeProjectWorkspaceId("proj-multi");
  const nativeMode = new Workspaces(new DataDir(root), root);
  const nativeRpc = new RpcRegistry();
  let follow!: StreamHandler;
  class Streams extends StreamRegistry {
    override register(name: string, callback: StreamHandler) {
      super.register(name, callback);
      if (name === "workspace/follow") follow = callback;
    }
  }
  nativeMode.register(nativeRpc, new Streams());
  nativeMode.syncNativeProjects(nativeProjects, new Map(), {}, new Map());
  nativeMode.setReferenceThreadSections(sections, nativeProjects, {}, true, false);
  const snapshots: ThreadSectionView[][] = [];
  await follow(
    {},
    {
      id: "fixture",
      closed: false,
      end() {},
      onClose() {},
      fail(code, message) {
        throw new Error(code + " " + message);
      },
      push(frame) {
        const msg = frame as {
          value?: { threadSections: ThreadSectionView[] };
          threadSections?: ThreadSectionView[];
        };
        const list = msg.value?.threadSections ?? msg.threadSections;
        if (list) snapshots.push(list);
      },
    },
  );
  assert.equal(nativeMode.byPath(dirFoo)?.workspaceId, nativeSingle);
  assert.deepEqual(snapshots[0]?.[1]?.workspaceIds, [nativeSingle]);
  assert.equal(
    snapshots[0]?.some((section) => section.workspaceIds?.includes(nativeMulti)),
    false,
  );
});

it("keeps a Web section override when a synced Desktop places the project in a third section", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-section-override-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = setup(root);
  first.workspaces.syncNativeProjects(projects, new Map(), {}, new Map(), true);
  first.refresh({ a: ["one"], b: ["two"] });
  assert.ok((await first.move({ workspaceId: one, sectionId: "b" })).ok);
  assert.ok((await first.move({ workspaceId: one, sectionId: "b", beforeWorkspaceId: null })).ok);
  const second = setup(root);
  second.workspaces.syncNativeProjects(projects, new Map(), {}, new Map(), true);
  second.refresh({ c: ["one"], b: ["two"] });
  const frames = await second.follow();
  assert.deepEqual(frames[0]?.[1]?.workspaceIds, [two, one]);
  assert.equal(frames[0]?.[2]?.workspaceIds, undefined);
  // Deleting the old anchor must not remove the still valid Web target.
  second.workspaces.pruneDeletedSection("a");
  assert.deepEqual(frames.at(-1)?.[1]?.workspaceIds, [two, one]);
  second.workspaces.pruneDeletedSection("b");
  assert.deepEqual(frames.at(-1)?.[2]?.workspaceIds, [one]);
});
