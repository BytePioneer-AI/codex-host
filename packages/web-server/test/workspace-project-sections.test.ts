import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { it } from "node:test";
import { DataDir } from "../src/store.ts";
import { RpcRegistry, StreamRegistry, type StreamHandler } from "../src/transport.ts";
import { remoteSessionId, remoteThreadSectionId } from "../src/remote-sessions.ts";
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
    follow: async (supportsAppearance = false) => {
      const snapshots: ThreadSectionView[][] = [];
      await follow(supportsAppearance ? { threadSectionsV1: true } : {}, {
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
      });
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

it("keeps remote sections host-qualified and outside local section mutations", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "peer-thread-sections-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { refresh, follow, move, workspaces } = setup(root);
  const local = { id: "same-section", name: "Local section", threadIds: ["same-thread"] };
  refresh({}, [local]);

  const hostId = "remote-peer:peer-1";
  const remoteId = remoteThreadSectionId(hostId, local.id);
  workspaces.setRemoteThreadSections(hostId, [
    {
      id: remoteId,
      name: "Peer section",
      threadIds: [remoteSessionId(hostId, "same-thread")],
    },
  ]);

  const frames = await follow();
  assert.deepEqual(frames.at(-1), [
    local,
    {
      id: remoteId,
      hostId,
      name: "Peer section",
      threadIds: [remoteSessionId(hostId, "same-thread")],
    },
  ]);
  assert.equal(workspaces.hasThreadSection(local.id), true);
  assert.equal(workspaces.hasThreadSection(remoteId), false);
  const moveRemoteProject = await move({ workspaceId: one, sectionId: remoteId });
  assert.equal(moveRemoteProject.ok, false);

  workspaces.removeRemoteThreadSections(hostId);
  assert.deepEqual(frames.at(-1), [local]);
});

it("ignores section removal for non-Peer hosts", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "peer-thread-sections-removal-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { workspaces } = setup(root);

  assert.doesNotThrow(() => workspaces.removeRemoteThreadSections("remote-ssh:desktop"));
  assert.doesNotThrow(() => workspaces.removeRemoteThreadSections("remote-control:desktop"));
});

it("passes Peer section appearance to capable viewers even when the local Host lacks it", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "peer-section-appearance-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const { workspaces, follow } = setup(root);
  const hostId = "remote-peer:peer-1";
  const section = { id: remoteThreadSectionId(hostId, "section"), name: "Peer", threadIds: [] };
  const appearance = { icon: "star", color: "blue" };
  workspaces.setRemoteThreadSections(hostId, [{ ...section, appearance }]);

  assert.deepEqual((await follow(true)).at(-1), [{ ...section, hostId, appearance }]);
  assert.deepEqual((await follow()).at(-1), [{ ...section, hostId }]);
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
