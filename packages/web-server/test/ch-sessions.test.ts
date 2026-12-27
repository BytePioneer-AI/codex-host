import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, readdirSync, existsSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve, sep } from "node:path";
import { it, type TestContext } from "node:test";
import { setImmediate as immediate } from "node:timers/promises";
import {
  CLIENT_THREAD_SECTION_MUTATIONS,
  NATIVE_CODEX_GOAL_METHOD,
  THREAD_ARCHIVE_CONFIRM_METHOD,
  THREAD_SECTION_CAPABILITY,
  THREAD_STEER_STRICT_TARGET_FIELD,
  clientWorkspaceSnapshotSchema,
  decodeHarnessPluginRoute,
  type ClientThreadSectionMutationResult,
  type ClientThreadSections,
} from "@codexhost/shared-contracts";
import { DataDir } from "../src/store.ts";
import { Workspaces, projectRootTitles } from "../src/workspaces.ts";
import {
  EventHub,
  RpcError,
  RpcRegistry,
  StreamRegistry,
  type StreamHandler,
} from "../src/transport.ts";
import { ChSessions } from "../src/ch-sessions.ts";
import { tryGenerateThreadTitle } from "../src/ch-thread-titles.ts";
import { createChHostClient, DesktopChHostClient } from "../src/ch-host-client.ts";
import { nativeProjectRootOwners, projectGroupRoot } from "../src/ch-project-groups.ts";
import { nativeProjectCommands } from "../src/ch-project-commands.ts";
import { peerEndpoint } from "../src/peer-manifest.ts";
import { FakeChChannel, startFakeChChannel } from "./support/ch-channel.ts";
import { FakeChHost, startFakeChDebugger } from "./support/ch-host.ts";
import { nativeCodex } from "./support/native-codex.ts";

it("routes /goal only for supported local Codex Threads and keeps other Harness inputs unclaimed", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-native-goal-"));
  const host = nativeCodex(new FakeChHost());
  host.add("native-thread", root).modelProvider = "openai";
  host.add("external-thread", root);
  const request = host.request.bind(host);
  const requests: Record<string, unknown>[] = [];
  let supported = true;
  host.request = async <R>(method: string, params: Record<string, unknown>): Promise<R> => {
    if (method === "experimentalFeature/list")
      return { data: [{ name: "goals", enabled: supported }] } as R;
    if (method === NATIVE_CODEX_GOAL_METHOD) {
      requests.push(params);
      if (!supported) throw new RpcError("host/rejected", "Method not found", { hostCode: -32601 });
      return { goal: null } as R;
    }
    return request<R>(method, params);
  };
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(async () => {
    await sessions.close();
    rmSync(root, { recursive: true, force: true });
  });
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  sessions.registerCommands(rpc);
  const list = (agentId: string) => rpc.dispatch("commands/list", { args: { agentId } });
  const execute = (agentId: string, line = "/goal") =>
    rpc.dispatch("commands/execute", { args: { agentId, line } });
  const draft = await rpc.dispatch("session/create", { args: { request: { cwd: root } } });
  assert.ok(draft.ok);
  const { sessionId } = draft.value as { sessionId: string };
  const nativeDraft = await execute(sessionId);
  assert.ok(!nativeDraft.ok);
  assert.equal(nativeDraft.error.code, "goal/objective-required");
  const draftCatalog = await list(sessionId);
  assert.ok(draftCatalog.ok);
  assert.ok((draftCatalog.value as { name: string }[]).some(({ name }) => name === "goal"));
  const externalSelection = await rpc.dispatch("session/selectModel", {
    args: { request: { sessionId, provider: "fake", model: "fake-model" } },
  });
  assert.ok(externalSelection.ok);
  for (const id of ["external-thread", sessionId, "web-remote:peer-thread"]) {
    assert.deepEqual(await execute(id, "/goal native for this Harness"), {
      ok: true,
      value: null,
    });
    const result = await list(id);
    assert.ok(result.ok);
    assert.ok(!(result.value as { name: string }[]).some(({ name }) => name === "goal"));
  }
  assert.deepEqual(requests, []);
  const catalog = await list("native-thread");
  assert.ok(catalog.ok);
  assert.deepEqual(
    (catalog.value as { name: string }[]).map(({ name }) => name),
    ["permission", "goal"],
  );
  assert.deepEqual(requests, [{ threadId: "native-thread", action: "get" }]);
  assert.ok(
    !host.requests.some(({ method }) =>
      ["thread/resume", "thread/start", "turn/start"].includes(method),
    ),
  );
  const bad = await execute("native-thread", "/goal pause now");
  assert.ok(!bad.ok);
  assert.equal(bad.error.code, "goal/invalid-arguments");
  supported = false;
  const unsupported = await list("native-thread");
  assert.ok(unsupported.ok);
  assert.deepEqual(
    (unsupported.value as { name: string }[]).map(({ name }) => name),
    ["permission"],
  );
  const direct = await execute("native-thread");
  assert.ok(!direct.ok);
  assert.equal(direct.error.code, "goal/unavailable");
  const nextDraft = await rpc.dispatch("session/create", { args: { request: { cwd: root } } });
  assert.ok(nextDraft.ok);
  const nextId = (nextDraft.value as { sessionId: string }).sessionId;
  const disabled = await list(nextId);
  assert.ok(disabled.ok);
  assert.ok(!(disabled.value as { name: string }[]).some(({ name }) => name === "goal"));
  assert.equal((await execute(nextId, "/goal Native goal from the first interaction")).ok, false);
  supported = true;
  const created = await execute(nextId, "/goal Native goal from the first interaction");
  assert.ok(created.ok, JSON.stringify(created));
  assert.ok(
    requests.some(
      (params) =>
        params.action === "create" &&
        params.objective === "Native goal from the first interaction" &&
        String(params.threadId).startsWith("native-created-"),
    ),
  );
  assert.ok(!host.requests.some(({ method }) => method === "turn/start"));
});

it("creates drafts with a requested Harness and Model without changing the defaults", async (t) => {
  const host = nativeCodex(new FakeChHost());
  host.inspection.catalog.models.push({ ref: { id: "alternate" }, label: "Alternate" });
  const { root, rpc } = setupSectionRpc(t, host);
  const selection = async (initialModel?: { harnessId?: string; model?: string }) => {
    const created = await rpc.dispatch("session/create", {
      args: { request: { cwd: root, initialModel } },
    });
    assert.ok(created.ok, JSON.stringify(created));
    const { sessionId } = created.value as { sessionId: string };
    const projections = await rpc.dispatch("session/projections", {
      args: { request: { sessionId } },
    });
    assert.ok(projections.ok);
    return (projections.value as { values: { modelSelection: { next: unknown } } }).values
      .modelSelection.next;
  };
  const defaults = await selection();
  assert.deepEqual(await selection({ harnessId: "fake" }), {
    provider: "fake",
    model: "native",
  });
  assert.deepEqual(await selection({ harnessId: "fake", model: "alternate" }), {
    provider: "fake",
    model: "alternate",
  });
  assert.deepEqual(await selection(), defaults);
  for (const initialModel of [{ harnessId: "missing" }, { harnessId: "fake", model: "missing" }]) {
    const result = await rpc.dispatch("session/create", {
      args: { request: { cwd: root, initialModel } },
    });
    assert.ok(!result.ok);
  }
  assert.ok(!host.requests.some(({ method }) => method === "turn/start"));
});

it("refreshes cached Harness inspection results on explicit Web RPC refresh", async (t) => {
  const host = new FakeChHost();
  const { root, rpc } = setupSectionRpc(t, host);
  const method = "codexhost/harness/inspect";
  const args = { cwd: root, harnessId: "fake" };
  const first = await rpc.dispatch(method, { args });
  assert.ok(first.ok);

  host.inspection.permissionModes.modes.push({ id: "review", label: "Review" });
  assert.ok(!JSON.stringify(first).includes('"review"'));
  assert.deepEqual(await rpc.dispatch(method, { args }), first);
  const refreshed = await rpc.dispatch(method, { args: { ...args, refresh: true } });
  assert.ok(refreshed.ok);
  assert.deepEqual(
    (refreshed.value as { permissionModes: { modes: { id: string }[] } }).permissionModes.modes.map(
      ({ id }) => id,
    ),
    ["ask", "auto", "review"],
  );
});

function setupSectionRpc(t: TestContext, host: FakeChHost, { projectCommands = false } = {}) {
  const root = mkdtempSync(join(tmpdir(), "ch-section-rpc-"));
  const workspaces = new Workspaces(new DataDir(root), root);
  const events = new EventHub(root);
  const sessions = new ChSessions(host, workspaces, events);
  t.after(async () => {
    await sessions.close();
    rmSync(root, { recursive: true, force: true });
  });
  let follow: StreamHandler | undefined;
  class WorkspaceStreams extends StreamRegistry {
    override register(name: string, handler: StreamHandler): void {
      super.register(name, handler);
      if (name === "workspace/follow") follow = handler;
    }
  }
  const rpc = new RpcRegistry();
  const streams = new WorkspaceStreams();
  workspaces.register(
    rpc,
    streams,
    projectCommands
      ? nativeProjectCommands(
          host,
          workspaces,
          () => sessions.refreshProjects(),
          (sessionId, projectId) => sessions.assignNativeProject(sessionId, projectId),
        )
      : undefined,
  );
  sessions.register(rpc, streams);
  return {
    rpc,
    root,
    workspaces,
    list: (args: Record<string, unknown> = {}) => rpc.dispatch("session/list", { args }),
    mutate: (op: "create" | "update" | "delete", request: object) =>
      rpc.dispatch(`workspace/${op}ThreadSection`, { args: { request } }),
    move: (request: object) =>
      rpc.dispatch("workspace/moveSessionToSection", { args: { request } }),
    subscribeAdded(onAdded: (sessionId: string) => void) {
      return events.handler(
        {},
        {
          id: "events",
          closed: false,
          push: (value) => {
            const frame = value as { event?: string; args: [{ sessionId: string }] };
            if (frame.event === "api-session/added") onAdded(frame.args[0].sessionId);
          },
          end: () => {},
          fail: (code, message) => {
            throw new Error(`${code} ${message}`);
          },
          onClose: (close) => t.after(close),
        },
      );
    },
    async subscribe(args: Record<string, unknown>, onSections?: (sections: unknown) => void) {
      assert.ok(follow);
      type Sections = {
        threadSections: unknown;
        [THREAD_SECTION_CAPABILITY]?: true;
        threadSectionsComplete?: true;
      };
      type Frame = { type: "baseline"; value: Sections } | ({ type: "threadSections" } & Sections);
      const frames: Frame[] = [];
      await follow(args, {
        id: "workspace",
        closed: false,
        push: (value) => {
          const frame = value as Frame;
          frames.push(frame);
          if (frame.type === "threadSections") onSections?.(frame.threadSections);
        },
        end: () => {},
        fail: (code, message) => {
          throw new Error(`${code} ${message}`);
        },
        onClose: (close) => t.after(close),
      });
      const first = frames[0];
      assert.ok(first?.type === "baseline");
      return {
        baseline: first.value,
        updates: () => frames.filter((frame) => frame.type === "threadSections"),
      };
    },
  };
}

const sectionFollowArgs = { [THREAD_SECTION_CAPABILITY]: true };
const completeSectionFollow = { ...sectionFollowArgs, threadSectionsComplete: true };

it("advertises section capability for an empty list only when both ends opt in", async (t) => {
  const host = new FakeChHost();
  const { list, subscribe } = setupSectionRpc(t, host);
  let supportsSections = false;
  let sections: ClientThreadSections["sections"] = [];
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method !== "codexhost/thread/sections/list") return request<T>(method, params);
    assert.deepEqual(params, { ...sectionFollowArgs, requireComplete: true });
    return { sections, ...(supportsSections ? sectionFollowArgs : {}) } as T;
  };
  assert.ok((await list()).ok);
  const capable = await subscribe(sectionFollowArgs);
  const legacy = await subscribe({});
  for (const follower of [capable, legacy]) {
    assert.deepEqual(follower.baseline.threadSections, []);
    assert.equal(Object.hasOwn(follower.baseline, THREAD_SECTION_CAPABILITY), false);
  }
  const section = { id: "legacy", name: "Existing section" };
  sections = [{ ...section, threads: [] }];
  assert.ok((await list()).ok);
  const legacyFrame = {
    type: "threadSections",
    threadSections: [{ ...section, threadIds: [] }],
  };
  assert.deepEqual(capable.updates(), [legacyFrame]);
  assert.deepEqual(legacy.updates(), [legacyFrame]);

  sections = [];
  supportsSections = true;
  assert.ok((await list()).ok);
  const empty = { type: "threadSections", threadSections: [] };
  assert.deepEqual(capable.updates().at(-1), { ...empty, ...completeSectionFollow });
  assert.deepEqual(legacy.updates().at(-1), empty);
  const capableBaseline = (await subscribe(sectionFollowArgs)).baseline;
  assert.deepEqual(capableBaseline.threadSections, []);
  assert.equal(capableBaseline[THREAD_SECTION_CAPABILITY], true);
  assert.equal(capableBaseline.threadSectionsComplete, true);
  const legacyBaseline = (await subscribe({ [THREAD_SECTION_CAPABILITY]: false })).baseline;
  assert.deepEqual(legacyBaseline.threadSections, []);
  assert.equal(Object.hasOwn(legacyBaseline, THREAD_SECTION_CAPABILITY), false);

  supportsSections = false;
  assert.ok((await list()).ok);
  assert.deepEqual(capable.updates(), [legacyFrame, { ...empty, ...completeSectionFollow }, empty]);
  assert.deepEqual(legacy.updates(), [legacyFrame, empty]);
});

it("publishes an empty official catalog as complete only while its source is available", async (t) => {
  const host = new FakeChHost();
  const { list, subscribe } = setupSectionRpc(t, host);
  const request = host.request.bind(host);
  let status: { officialUnavailable?: true; complete?: false } = { officialUnavailable: true };
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method !== "codexhost/thread/sections/list") return request<T>(method, params);
    assert.equal(params.requireComplete, true);
    return { ...sectionFollowArgs, ...status, sections: [] } as T;
  };

  const beforeLoad = await subscribe(sectionFollowArgs);
  assert.equal(beforeLoad.baseline.threadSectionsComplete, undefined);
  assert.ok((await list()).ok);
  const degraded = await subscribe(sectionFollowArgs);
  assert.equal(degraded.baseline[THREAD_SECTION_CAPABILITY], true);
  assert.equal(degraded.baseline.threadSectionsComplete, undefined);
  assert.deepEqual(degraded.baseline.threadSections, []);

  status = {};
  assert.ok((await list()).ok);
  const empty = { type: "threadSections", threadSections: [] };
  assert.deepEqual(degraded.updates(), [{ ...empty, ...completeSectionFollow }]);

  status = { complete: false };
  assert.ok((await list()).ok);
  assert.deepEqual(degraded.updates().at(-1), { ...empty, ...sectionFollowArgs });
  assert.equal((await subscribe(sectionFollowArgs)).baseline.threadSectionsComplete, undefined);
});

it("projects confirmed section writes to capable and legacy Workspace followers", async (t) => {
  const host = new FakeChHost();
  const { root, workspaces, list, mutate, subscribe } = setupSectionRpc(t, host);
  const row = host.add("member", root);
  const appearance = { color: "new-native-color", icon: "new-native-icon" };
  const original = { id: "original", name: "Research", threadIds: [row.id] };
  const plain = { id: "unthemed", name: "Unthemed", threadIds: [] };
  const themed = { ...plain, appearance: null };
  let sections: ClientThreadSections["sections"] = [
    { id: original.id, name: original.name, threads: [{ id: row.id }] },
    { id: themed.id, name: themed.name, threads: [], appearance: null },
  ];
  const request = host.request.bind(host);
  const created = { id: "new", name: "Research", appearance };
  const renamed = { ...created, name: "New name" };
  const cleared = { ...renamed, appearance: null };
  const confirmed = (section: typeof created | typeof cleared | null, sectionId = created.id) => ({
    status: "confirmed",
    sectionId,
    section,
    syncPending: false,
  });
  const writes: Array<{ method: string; params: Record<string, unknown> }> = [];
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/thread/sections/list") {
      assert.deepEqual(params, { ...sectionFollowArgs, requireComplete: true });
      return { sections, ...sectionFollowArgs } as T;
    }
    if (method === CLIENT_THREAD_SECTION_MUTATIONS.create.method) {
      writes.push({ method, params });
      sections = [...sections, { ...created, threads: [] }];
      return confirmed(created) as T;
    }
    if (method === CLIENT_THREAD_SECTION_MUTATIONS.update.method) {
      writes.push({ method, params });
      const updated = params.appearance === null ? cleared : renamed;
      sections = sections.map((section) =>
        section.id === updated.id ? { ...section, ...updated } : section,
      );
      return confirmed(updated) as T;
    }
    if (method === CLIENT_THREAD_SECTION_MUTATIONS.delete.method) {
      writes.push({ method, params });
      sections = sections.filter(({ id }) => id !== original.id);
      return confirmed(null, original.id) as T;
    }
    return request<T>(method, params);
  };
  assert.ok((await list()).ok);
  const capable = await subscribe(sectionFollowArgs);
  const legacy = await subscribe({});
  assert.deepEqual(capable.baseline.threadSections, [original, themed]);
  assert.equal(capable.baseline[THREAD_SECTION_CAPABILITY], true);
  assert.deepEqual(legacy.baseline.threadSections, [original, plain]);
  assert.equal(Object.hasOwn(legacy.baseline, THREAD_SECTION_CAPABILITY), false);
  const invalid = await mutate("create", { name: "  " });
  assert.ok(!invalid.ok);
  assert.equal(invalid.error.code, "workspace/section-invalid");
  assert.deepEqual(writes, []);

  assert.deepEqual(await mutate("create", { name: " Research " }), {
    ok: true,
    value: confirmed(created),
  });
  assert.deepEqual(await mutate("update", { sectionId: created.id, name: " New name " }), {
    ok: true,
    value: confirmed(renamed),
  });
  const project = workspaces.ownerOf(row.id);
  assert.ok(project);
  assert.deepEqual(await mutate("delete", { sectionId: original.id }), {
    ok: true,
    value: confirmed(null, original.id),
  });
  assert.deepEqual(workspaces.ownerOf(row.id), project);
  assert.equal(workspaces.isArchived(row.id), false);
  assert.deepEqual(writes, [
    { method: CLIENT_THREAD_SECTION_MUTATIONS.create.method, params: { name: created.name } },
    {
      method: CLIENT_THREAD_SECTION_MUTATIONS.update.method,
      params: { sectionId: renamed.id, name: renamed.name },
    },
    { method: CLIENT_THREAD_SECTION_MUTATIONS.delete.method, params: { sectionId: original.id } },
  ]);
  const frame = (...threadSections: unknown[]) => ({ type: "threadSections", threadSections });
  const capableFrame = (...threadSections: unknown[]) => ({
    ...frame(...threadSections),
    ...completeSectionFollow,
  });
  const visible = ({ id, name }: typeof created) => ({ id, name, threadIds: [] });
  assert.deepEqual(capable.updates(), [
    capableFrame(original, themed, { ...created, threadIds: [] }),
    capableFrame(original, themed, { ...renamed, threadIds: [] }),
    capableFrame(themed, { ...renamed, threadIds: [] }),
  ]);
  assert.deepEqual(legacy.updates(), [
    frame(original, plain, visible(created)),
    frame(original, plain, visible(renamed)),
    frame(plain, visible(renamed)),
  ]);

  const clear = { sectionId: renamed.id, name: renamed.name, appearance: null };
  assert.deepEqual(await mutate("update", clear), {
    ok: true,
    value: confirmed(cleared),
  });
  assert.deepEqual(writes.at(-1), {
    method: CLIENT_THREAD_SECTION_MUTATIONS.update.method,
    params: clear,
  });
  assert.deepEqual(
    capable.updates().at(-1),
    capableFrame(themed, { ...visible(renamed), appearance: null }),
  );
  assert.equal(legacy.updates().length, 3);
});

it("reconciles a section mutation after an in-flight catalog read", async (t) => {
  const host = new FakeChHost();
  const { list, mutate, subscribe } = setupSectionRpc(t, host);
  const entered = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const committed = Promise.withResolvers<undefined>();
  const section = { id: "created", name: "Research", appearance: null };
  let sections: ClientThreadSections["sections"] = [];
  let sectionReads = 0;
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/thread/sections/list") {
      const snapshot = { sections, ...sectionFollowArgs };
      if (++sectionReads === 1) {
        entered.resolve(undefined);
        await release.promise;
      }
      return snapshot as T;
    }
    if (method === CLIENT_THREAD_SECTION_MUTATIONS.create.method) {
      sections = [{ ...section, threads: [] }];
      committed.resolve(undefined);
      return { status: "confirmed", sectionId: section.id, section, syncPending: false } as T;
    }
    return request<T>(method, params);
  };
  const workspace = await subscribe({});
  const stale = list();
  await entered.promise;
  const creating = mutate("create", { name: section.name });
  await committed.promise;
  await immediate();
  release.resolve(undefined);
  assert.ok((await stale).ok);
  assert.ok((await creating).ok);
  assert.equal(sectionReads, 2);
  assert.deepEqual(workspace.updates(), [
    {
      type: "threadSections",
      threadSections: [{ id: section.id, name: section.name, threadIds: [] }],
    },
  ]);
});

it("preserves rejection and pending, and never retries a section write with unknown outcome", async (t) => {
  const host = new FakeChHost();
  const { mutate } = setupSectionRpc(t, host);
  let reads = 0;
  let writes = 0;
  let error: RpcError | undefined;
  let result: ClientThreadSectionMutationResult | { status: "invalid" } = { status: "unknown" };
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/thread/sections/list") {
      reads++;
      return { sections: [{ id: "unrelated", name: "Research", threads: [] }] } as T;
    }
    if (method === CLIENT_THREAD_SECTION_MUTATIONS.create.method) {
      writes++;
      if (error) throw error;
      return result as T;
    }
    return request<T>(method, params);
  };
  const create = () => mutate("create", { name: "Research" });
  const rejectedCodes = [-32601, -32602, -32603];
  for (const code of rejectedCodes) {
    error = new RpcError("host/rejected", "Original rejection", { hostCode: code });
    assert.deepEqual(await create(), {
      ok: false,
      error: { code: error.code, message: error.message, details: error.details },
    });
  }
  assert.equal(reads, 0);
  const ambiguous = [
    undefined,
    new RpcError("host/disconnected", "Lost CDP response"),
    new RpcError("remote/offline", "Remote disconnected"),
    new RpcError("host/resync", "Obsolete reply", { hostCode: -32094 }),
    new RpcError("host/rejected", "CH connection lost", { hostCode: -32093 }),
  ];
  for (const failure of ambiguous) {
    error = failure;
    assert.deepEqual(await create(), { ok: true, value: { status: "unknown" } });
  }
  error = undefined;
  result = { status: "invalid" };
  assert.deepEqual(await create(), { ok: true, value: { status: "unknown" } });
  assert.equal(reads, ambiguous.length + 1);
  assert.equal(writes, ambiguous.length + rejectedCodes.length + 1);

  result = {
    status: "confirmed",
    sectionId: "created",
    section: { id: "created", name: "Research", appearance: null },
    syncPending: true,
  };
  host.projects = async () => {
    throw new Error("Workspace projection unavailable");
  };
  assert.deepEqual(await create(), { ok: true, value: result });
  assert.equal(reads, ambiguous.length + 2);
  assert.equal(writes, ambiguous.length + rejectedCodes.length + 2);
});

it("retries a shared sections change after a catalog read and preserves the projection on failure", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = new FakeChChannel();
  host.online = false;
  const { list, subscribe } = setupSectionRpc(t, host);
  host.online = true;
  for (const listener of host.listeners) listener({ type: "connection", online: true });
  const entered = Promise.withResolvers<undefined>();
  const release = Promise.withResolvers<undefined>();
  const published = Promise.withResolvers<unknown>();
  let name = "Initial";
  let reads = 0;
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/thread/sections/list") {
      const snapshot = { sections: [{ id: "shared", name, threads: [] }], ...sectionFollowArgs };
      if (++reads === 1) {
        entered.resolve(undefined);
        await release.promise;
      }
      if (reads === 2) throw new RpcError("host/disconnected", "Sections read failed");
      return snapshot as T;
    }
    return request<T>(method, params);
  };
  let updates = 0;
  const browser = await subscribe(sectionFollowArgs, (sections) => {
    if (++updates === 3) published.resolve(sections);
  });
  const stale = list();
  await entered.promise;
  name = "Renamed";
  const change = {
    type: "sections-changed" as const,
    cursor: { epoch: host.epoch, sequence: ++host.sequence },
  };
  for (const listener of host.listeners) listener(change);
  t.mock.timers.tick(100);
  release.resolve(undefined);
  assert.ok((await stale).ok);
  await immediate();
  assert.equal(reads, 2);
  assert.deepEqual(browser.updates(), [
    {
      type: "threadSections",
      threadSections: [{ id: "shared", name: "Initial", threadIds: [] }],
      ...completeSectionFollow,
    },
    {
      type: "threadSections",
      threadSections: [{ id: "shared", name: "Initial", threadIds: [] }],
      ...sectionFollowArgs,
    },
  ]);
  const baseline = (await subscribe(sectionFollowArgs)).baseline;
  assert.equal(baseline[THREAD_SECTION_CAPABILITY], true);
  assert.deepEqual(baseline.threadSections, [{ id: "shared", name: "Initial", threadIds: [] }]);
  t.mock.timers.tick(1000);
  assert.deepEqual(await published.promise, [{ id: "shared", name, threadIds: [] }]);
  assert.equal(reads, 3);
  assert.deepEqual(browser.updates().at(-1), {
    type: "threadSections",
    threadSections: [{ id: "shared", name, threadIds: [] }],
    ...completeSectionFollow,
  });
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> =>
    method === "codexhost/thread/sections/list"
      ? ({
          ...sectionFollowArgs,
          complete: false,
          sections: [{ id: "native-only", name: "Native only", threads: [] }],
        } as T)
      : request<T>(method, params);
  assert.ok((await list()).ok);
  assert.deepEqual((await subscribe(sectionFollowArgs)).baseline.threadSections, [
    { id: "shared", name, threadIds: [] },
  ]);
});

it("stops advertising section support without retrying unsupported section reads", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = new FakeChChannel();
  host.online = false;
  const { list, subscribe } = setupSectionRpc(t, host);
  host.online = true;
  for (const listener of host.listeners) listener({ type: "connection", online: true });
  let reads = 0;
  const request = host.request.bind(host);
  const section = { id: "shared", name: "Research" };
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/thread/sections/list") {
      if (++reads > 1)
        throw new RpcError("host/rejected", "Method not found", { hostCode: -32601 });
      return {
        sections: [{ ...section, threads: [], appearance: null }],
        ...sectionFollowArgs,
      } as T;
    }
    return request<T>(method, params);
  };
  assert.ok((await list()).ok);
  const capable = await subscribe(sectionFollowArgs);
  const legacy = await subscribe({});
  const event = {
    type: "sections-changed" as const,
    cursor: { epoch: host.epoch, sequence: ++host.sequence },
  };
  for (const listener of host.listeners) listener(event);
  t.mock.timers.tick(100);
  await immediate();
  assert.equal(reads, 2);
  assert.deepEqual(capable.updates(), [
    { type: "threadSections", threadSections: [{ ...section, threadIds: [] }] },
  ]);
  assert.deepEqual(legacy.updates(), []);
  t.mock.timers.tick(1000);
  await immediate();
  assert.equal(reads, 2);
});

it("preserves native project placements while switching to a legacy section projection", async (t) => {
  const host = new FakeChHost();
  const { root, workspaces, list, subscribe } = setupSectionRpc(t, host);
  const cwd = join(root, "shared");
  const projects = host.projectSnapshot;
  projects.nativeProjects = true;
  projects.projects.push(
    { id: "first", name: "First", rootPaths: [cwd] },
    { id: "second", name: "Second", rootPaths: [cwd] },
  );
  projects.sectionProjects = { research: ["second", "first"] };
  const section = { id: "research", name: "Research" };
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method !== "codexhost/thread/sections/list") return request<T>(method, params);
    return (
      projects.nativeProjects
        ? { ...sectionFollowArgs, sections: [{ ...section, threads: [], appearance: null }] }
        : { sections: [{ ...section, threads: [] }] }
    ) as T;
  };
  assert.ok((await list()).ok);
  const current = await subscribe(sectionFollowArgs);
  const legacy = await subscribe({});
  const workspaceIds = ["second", "first"].map((id) => {
    const workspace = workspaces.list().find(({ projectId }) => projectId === id);
    assert.ok(workspace);
    return workspace.workspaceId;
  });
  const projected = { ...section, threadIds: [], workspaceIds };
  assert.equal(current.baseline[THREAD_SECTION_CAPABILITY], true);
  assert.deepEqual(current.baseline.threadSections, [{ ...projected, appearance: null }]);
  assert.deepEqual(legacy.baseline.threadSections, [projected]);

  delete projects.nativeProjects;
  delete projects.sectionProjects;
  assert.ok((await list()).ok);
  assert.deepEqual(current.updates(), [{ type: "threadSections", threadSections: [projected] }]);
  assert.deepEqual(legacy.updates(), []);
});

for (const direction of ["native to fallback", "fallback to native"] as const) {
  it(`keeps project definitions, assignments and section references together (${direction})`, async (t) => {
    const host = new FakeChHost();
    const { root, workspaces, list, subscribe } = setupSectionRpc(t, host);
    const row = host.add("worktree-thread", join(root, "outside-worktree"), "Worktree", false);
    const native = { id: "native", name: "Native", rootPaths: [join(root, "native")] };
    const legacy = { id: "legacy", name: "Desktop", rootPaths: [join(root, "legacy")] };
    const snapshot = (project: typeof native) => ({
      projects: [project],
      assignments: { [row.id]: project.id },
      projectless: [],
      pinnedProjects: [project.id],
      sectionProjects: { research: ["obsolete", project.id] },
    });
    const nativeRead = { ...snapshot(native), nativeProjects: true as const };
    const fallbackRead = { ...snapshot(legacy), nativeProjectsEmpty: true as const };
    const toFallback = direction === "native to fallback";
    const [first, second] = toFallback ? [nativeRead, fallbackRead] : [fallbackRead, nativeRead];
    let reads = 0;
    host.projects = async () => structuredClone(reads++ === 0 ? first : second);
    const section = { id: "research", name: "Research" };
    const request = host.request.bind(host);
    host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> =>
      method === "codexhost/thread/sections/list"
        ? ({ sections: [{ ...section, threads: [{ id: row.id }] }] } as T)
        : request<T>(method, params);

    assert.ok((await list()).ok);
    const workspace = workspaces.ownerOf(row.id);
    const expected = toFallback ? legacy : native;
    assert.ok(workspace);
    assert.equal(workspace.path, expected.rootPaths[0]);
    assert.equal(workspace.title, expected.name);
    assert.deepEqual(
      workspaces.list().map(({ path }) => path),
      expected.rootPaths,
    );
    assert.deepEqual(workspaces.pinnedWorkspaceIds(), [workspace.workspaceId]);
    assert.deepEqual((await subscribe({})).baseline.threadSections, [
      { ...section, threadIds: [row.id], workspaceIds: [workspace.workspaceId] },
    ]);
  });
}

it("shares canonical CH identity and cwd without a Web index/history or physical mkdir", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-web-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChHost();
  host.add("gui-thread", join(root, "deleted-worktree"));
  const data = new DataDir(root),
    events = new EventHub(root),
    workspaces = new Workspaces(data, root),
    sessions = new ChSessions(host, workspaces, events),
    rpc = new RpcRegistry();
  t.after(() => sessions.close());
  sessions.register(rpc, new StreamRegistry());
  sessions.registerCommands(rpc);
  const emitted = t.mock.method(events, "emit");
  const call = async <T>(method: string, args: object = {}): Promise<T> => {
    const result = await rpc.dispatch(method, { args });
    assert.ok(result.ok, result.ok ? undefined : result.error.message);
    return result.value as T;
  };
  const commands = await call<Array<{ name: string; input?: { hint: string } }>>("commands/list");
  assert.deepEqual(
    commands.map((command) => command.name),
    ["permission"],
  );
  assert.equal(commands[0]?.input?.hint, "<mode>");
  const list = await call<{
    items: Array<{
      sessionId: string;
      cwd: string;
      projections: { values: Record<string, unknown> };
    }>;
  }>("session/list");
  assert.equal(list.items[0]?.sessionId, "gui-thread");
  assert.deepEqual(list.items[0]?.projections.values.threadReference, { hostId: "local" });
  assert.equal(workspaces.ownerOf("gui-thread")?.path, join(root, "deleted-worktree"));
  assert.equal(existsSync(join(root, "deleted-worktree")), false);
  const projections = await call<{ values: Record<string, unknown> }>("session/projections", {
    request: { sessionId: "gui-thread" },
  });
  assert.deepEqual(projections.values.attachmentInput, { enabled: false });
  assert.deepEqual(projections.values.threadReference, { hostId: "local" });
  const canonical = host.threads.get("gui-thread");
  assert.ok(canonical);
  assert.equal(canonical.cwd, join(root, "deleted-worktree"));
  assert.deepEqual(readdirSync(root), ["workspaces.json"]);
  const draft = await call<{ sessionId: string }>("session/create", { request: { cwd: root } });
  assert.equal(
    host.requests.some((req) => req.method === "thread/start"),
    false,
    "creating browser draft must not allocate native history",
  );
  await call("session/prompt", {
    request: {
      sessionId: draft.sessionId,
      requestId: "send-1",
      content: [{ type: "text", text: "hello from Web" }],
      mode: "queue",
    },
  });
  const created = [...host.threads.values()].find((row) => row.id !== "gui-thread");
  assert.ok(created);
  assert.equal(created.cwd, root);
  assert.equal(created.turns.length, 1);
  const lifecycle = emitted.mock.calls.map((call) => call.arguments);
  const bound = lifecycle.findIndex(([event]) => event === "codexhost/session-bound");
  const removed = lifecycle.findIndex(
    ([event, id]) => event === "api-session/removed" && id === draft.sessionId,
  );
  assert.ok(bound >= 0 && removed > bound, "remove the draft only after canonical navigation");
  assert.deepEqual(lifecycle[bound], ["codexhost/session-bound", draft.sessionId, created.id]);
  assert.ok(!lifecycle.some(([event, id]) => event === "api-session/removed" && id === created.id));
  const start = host.requests.find((req) => req.method === "thread/start");
  assert.ok(start);
  assert.equal("projectId" in start.params, false);
  assert.equal(host.requests.filter((req) => req.method === "turn/start").length, 1);
  const again = await call<{ items: Array<{ sessionId: string }> }>("session/list");
  assert.ok(again.items.some((row) => row.sessionId === created.id));
  assert.ok(!again.items.some((row) => row.sessionId === draft.sessionId));
  assert.deepEqual(readdirSync(root), ["workspaces.json"]);
});

it("respects native titles, manual renames and prompt fallback on new external Threads", async (t) => {
  for (const generation of ["null", "failure", "success", "renamed", "native"] as const) {
    await t.test(generation, async (t) => {
      const root = mkdtempSync(join(tmpdir(), "ch-first-title-"));
      const host = new FakeChHost();
      const title = Promise.withResolvers<string | null>();
      const request = host.request.bind(host);
      host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
        if (method === "codexhost/thread/inspect" && generation === "native")
          return { ...(await request<object>(method, params)), nativeAutoTitle: true } as T;
        if (method === "codexhost/thread/title/generate") {
          host.requests.push({ method, params });
          return (await title.promise) as T;
        }
        if (method === "thread/start") {
          const result = await request<{ thread: { id: string; name: string } }>(method, params);
          const row = host.threads.get(result.thread.id);
          assert.ok(row);
          row.name = result.thread.name = "";
          return result as T;
        }
        return request<T>(method, params);
      };
      const sessions = new ChSessions(
        host,
        new Workspaces(new DataDir(root), root),
        new EventHub(root),
      );
      t.after(async () => {
        title.resolve(null);
        await sessions.close();
        rmSync(root, { recursive: true, force: true });
      });
      const rpc = new RpcRegistry();
      sessions.register(rpc, new StreamRegistry());
      const draft = await rpc.dispatch("session/create", { args: { request: { cwd: root } } });
      assert.ok(draft.ok);
      const { sessionId } = draft.value as { sessionId: string };
      const firstSixty = "Fix the title " + "🧰".repeat(46);
      const accepted = await rpc.dispatch("session/prompt", {
        args: {
          request: {
            sessionId,
            requestId: "first",
            content: [{ type: "text", text: "  Fix   the\n title " + "🧰".repeat(46) + " more" }],
            mode: "queue",
          },
        },
      });
      assert.deepEqual(accepted, { ok: true, value: { accepted: true } });
      const thread = [...host.threads.values()][0];
      assert.ok(thread);
      if (generation === "renamed")
        await host.request("thread/name/set", { threadId: thread.id, name: "My title" });
      if (generation === "failure") title.reject(new Error("Native title unavailable"));
      else title.resolve(generation === "success" ? "Generated title" : null);
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (generation === "native") {
        assert.equal(
          host.requests.some((r) => r.method === "codexhost/thread/title/generate"),
          false,
        );
        assert.equal(thread.name, "");
        return;
      }
      const expected =
        generation === "renamed"
          ? "My title"
          : generation === "success"
            ? "Generated title"
            : firstSixty + "…";
      assert.equal(thread.name, expected);
    });
  }
});

it("retries codexhost/thread/title/generate without threadId when a legacy host rejects -32602", async () => {
  const seenParams: Array<Record<string, unknown>> = [];
  const row = { id: "thread-legacy", cwd: "/synthetic", name: "" };
  const host = {
    request: async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
      if (method === "codexhost/thread/title/generate") {
        seenParams.push(params);
        if ("threadId" in params) {
          throw new RpcError("host/rejected", "Invalid title generation input", {
            hostCode: -32602,
          });
        }
        return "Legacy host title" as T;
      }
      if (method === "thread/read") return { thread: { ...row } } as T;
      if (method === "thread/name/set") {
        row.name = String(params.name);
        return {} as T;
      }
      throw new Error(`Unexpected method: ${method}`);
    },
  } as unknown as Parameters<typeof tryGenerateThreadTitle>[0];

  const changed = await tryGenerateThreadTitle(host, row as never, "Fix bug", true, () => true);
  assert.equal(changed, true);
  assert.equal(row.name, "Legacy host title");
  assert.deepEqual(seenParams, [
    { prompt: "Fix bug", cwd: "/synthetic", threadId: "thread-legacy" },
    { prompt: "Fix bug", cwd: "/synthetic" },
  ]);
});

it("propagates native section membership and summaries to browsers that did not paginate", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-native-sections-"));
  const host = nativeCodex(new FakeChHost());
  const ordinary = host.add("native-ordinary", root);
  const older = host.add("native-outside-catalog", root);
  const later = host.add("native-found-by-section", root);
  const pageMember = host.add("native-found-by-page", root);
  const pageOrdinary = host.add("native-page-ordinary", root);
  const discoveredDuringMove = host.add("native-discovered-during-move", root);
  for (const row of [ordinary, older, later, pageMember, pageOrdinary, discoveredDuringMove])
    row.modelProvider = "openai";
  const external = host.add("external-member", join(root, "external-project"));
  const missingExternal = { ...external, id: "external-outside-catalog" };
  const members = [{ ...older, archived: false }, external, missingExternal];
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/thread/sections/list")
      return {
        sections: [{ id: "research", name: "Research", threads: members }],
        ...sectionFollowArgs,
      } as T;
    if (method === "codexhost/thread/sections/move") {
      const target = params.sectionId;
      if (params.threadId === pageOrdinary.id) {
        members.push(pageOrdinary);
        return {} as T;
      }
      assert.deepEqual(params, { threadId: external.id, sectionId: target });
      if (target === null) {
        members.splice(members.indexOf(external), 1);
        members.push({ ...discoveredDuringMove, archived: false });
      } else if (target === "research") members.push(external);
      else assert.fail("Unexpected section target");
      return {} as T;
    }
    if (method === "codexhost/thread/catalog/read") {
      const continuation = params.officialCursor !== undefined;
      const rows = continuation ? [pageMember, pageOrdinary] : [ordinary, external];
      return {
        threads: rows.map((row) => ({ ...row, turns: [] })),
        ownership: rows.map((row) => host.threadOwnership(row.id)),
        officialCursor: { live: continuation ? null : "next" },
        archivedThreadIds: [],
      } as T;
    }
    return request<T>(method, params);
  };
  const data = new DataDir(root);
  const workspaces = new Workspaces(data, root);
  const events = new EventHub(root);
  const sessions = new ChSessions(host, workspaces, events);
  workspaces.setReferenceArchives([older.id]);
  t.after(async () => {
    await sessions.close();
    rmSync(root, { recursive: true, force: true });
  });
  const rpc = new RpcRegistry();
  let follow: StreamHandler | undefined;
  class WorkspaceStreams extends StreamRegistry {
    override register(name: string, callback: StreamHandler) {
      super.register(name, callback);
      if (name === "workspace/follow") follow = callback;
    }
  }
  const streams = new WorkspaceStreams();
  workspaces.register(rpc, streams);
  sessions.register(rpc, streams);
  assert.ok(follow);
  const closeHandlers: Array<() => void> = [];
  const subscribe = async (
    id: string,
    handler: StreamHandler,
    onFrame?: (frame: unknown) => void,
  ) => {
    const frames: unknown[] = [];
    await handler(
      {},
      {
        id,
        closed: false,
        push: (frame) => {
          frames.push(frame);
          onFrame?.(frame);
        },
        end: () => {},
        fail: (code, message) => {
          throw new Error(`${code} ${message}`);
        },
        onClose: (close) => closeHandlers.push(close),
      },
    );
    return frames;
  };
  const list = async (args = {}) => {
    const result = await rpc.dispatch("session/list", { args });
    assert.ok(result.ok, result.ok ? undefined : result.error.message);
    const { items, nextCursor } = result.value as {
      items: Array<{ sessionId: string }>;
      nextCursor: string | null;
    };
    return { ids: items.map((row) => row.sessionId).sort(), cursor: nextCursor };
  };
  const sectionFrame = (...threadIds: string[]) => ({
    type: "threadSections",
    threadSections: [{ id: "research", name: "Research", threadIds }],
  });
  try {
    await subscribe("A/events", events.handler);
    await subscribe("A/workspace", follow);
    const firstA = await list();
    const eventsB = await subscribe("B/events", events.handler);
    const isSectionUpdate = (frame: unknown) =>
      frame !== null &&
      typeof frame === "object" &&
      "type" in frame &&
      frame.type === "threadSections";
    const addedB = () =>
      (eventsB as Array<{ type: string; event: string; args: [{ sessionId: string }] }>)
        .filter((frame) => frame.type === "emit" && frame.event === "api-session/added")
        .map((frame) => frame.args[0].sessionId)
        .sort();
    const addedBeforeSection: string[][] = [];
    const workspaceB = await subscribe("B/workspace", follow, (frame) => {
      if (isSectionUpdate(frame)) addedBeforeSection.push(addedB());
    });
    const firstB = await list();
    assert.deepEqual(firstA.ids, [ordinary.id, older.id, external.id].sort());
    assert.deepEqual(firstB, firstA);
    assert.ok(firstA.cursor);
    assert.equal(workspaces.isArchived(older.id), false);

    // Desktop moves two old Threads: one is on A's next page, the other is read from the section.
    members.push({ ...pageMember, archived: false }, { ...later, archived: false });
    eventsB.length = 0;
    const continuedA = await list({ cursor: firstA.cursor });
    assert.deepEqual(continuedA.ids, [pageMember.id, pageOrdinary.id, later.id].sort());
    assert.deepEqual(workspaceB.filter(isSectionUpdate), [
      sectionFrame(older.id, external.id, pageMember.id, later.id),
    ]);

    const duringContinuation = addedB();
    eventsB.length = 0;
    pageOrdinary.updatedAt += 1;
    const continuedAgain = await list({ cursor: firstA.cursor });
    assert.ok(continuedAgain.ids.includes(pageOrdinary.id));
    assert.deepEqual(addedB(), [], "updates to a request-local row must also stay request-local");
    eventsB.length = 0;
    // Another first-page read includes the section members in its RPC response, but B does not call it.
    const refreshedA = await list();
    assert.deepEqual(
      refreshedA.ids,
      [ordinary.id, older.id, pageMember.id, later.id, external.id].sort(),
    );
    assert.deepEqual(
      { duringContinuation, afterRefresh: addedB() },
      { duringContinuation: [pageMember.id, later.id].sort(), afterRefresh: [] },
      "B must receive the new section summaries immediately, not ordinary pagination rows",
    );

    const project = workspaces.ownerOf(external.id);
    assert.equal(project?.path, external.cwd);
    const move = (sectionId: string | null) =>
      rpc.dispatch("workspace/moveSessionToSection", {
        args: { request: { sessionId: external.id, sectionId } },
      });
    eventsB.length = 0;
    assert.deepEqual(await move(null), { ok: true, value: { sectionId: null } });
    assert.deepEqual(addedB(), [discoveredDuringMove.id]);
    assert.deepEqual(await move("research"), { ok: true, value: { sectionId: "research" } });
    assert.deepEqual(workspaceB.filter(isSectionUpdate).slice(-2), [
      sectionFrame(older.id, pageMember.id, later.id, discoveredDuringMove.id),
      sectionFrame(older.id, pageMember.id, later.id, discoveredDuringMove.id, external.id),
    ]);
    assert.deepEqual(workspaces.ownerOf(external.id), project);
    eventsB.length = 0;
    assert.ok(
      (
        await rpc.dispatch("workspace/moveSessionToSection", {
          args: { request: { sessionId: pageOrdinary.id, sectionId: "research" } },
        })
      ).ok,
    );
    assert.deepEqual(addedB(), [pageOrdinary.id]);
    assert.deepEqual(
      addedBeforeSection.at(-1),
      [pageOrdinary.id],
      "B must receive the private continuation summary before the section frame that references it",
    );
    assert.deepEqual(
      workspaceB.filter(isSectionUpdate).at(-1),
      sectionFrame(
        older.id,
        pageMember.id,
        later.id,
        discoveredDuringMove.id,
        external.id,
        pageOrdinary.id,
      ),
    );
  } finally {
    for (const handler of closeHandlers) handler();
  }
});

it("publishes a slid-out head row when a new browser first sees it in a section", async (t) => {
  const host = nativeCodex(new FakeChHost());
  const { root, list, move, subscribe, subscribeAdded } = setupSectionRpc(t, host);
  const formerHead = host.add("native-former-head", root);
  const head = host.add("native-current-head", root);
  const retained = host.add("native-retained-section-member", root);
  const deferred = host.add("native-deferred-section-member", root);
  const continuationOnly = host.add("native-continuation-only", root);
  const archived = host.add("native-archived", root);
  const archivedViewOnly = host.add("native-archive-view-only", root);
  for (const row of [
    formerHead,
    head,
    retained,
    deferred,
    continuationOnly,
    archived,
    archivedViewOnly,
  ])
    row.modelProvider = "openai";
  host.projectSnapshot.nativeProjects = true;
  const section = { id: "research", name: "Research" };
  let headRows = [formerHead];
  let sectionRows = [retained];
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/thread/sections/move") {
      assert.deepEqual(params, { threadId: formerHead.id, sectionId: section.id });
      sectionRows = [retained, formerHead, deferred, archivedViewOnly, continuationOnly];
      return {} as T;
    }
    if (method === "codexhost/thread/sections/list")
      return { ...sectionFollowArgs, sections: [{ ...section, threads: sectionRows }] } as T;
    if (method === "codexhost/thread/catalog/read") {
      const includeArchived = params.includeArchived === true;
      const rows = includeArchived
        ? [...headRows, archived, archivedViewOnly]
        : params.officialCursor
          ? [formerHead, continuationOnly]
          : headRows;
      return {
        threads: rows.map((row) => ({ ...row, turns: [] })),
        ownership: rows.map((row) => host.threadOwnership(row.id)),
        officialCursor: { live: "next" },
        archivedThreadIds: includeArchived ? [archived.id] : [],
      } as T;
    }
    return request<T>(method, params);
  };
  const listIds = async (args?: Record<string, unknown>) => {
    const result = await list(args);
    assert.ok(result.ok);
    const value = result.value as {
      items: Array<{ sessionId: string }>;
      nextCursor: string | null;
    };
    return { ids: value.items.map(({ sessionId }) => sessionId).sort(), cursor: value.nextCursor };
  };
  assert.deepEqual((await listIds()).ids, [formerHead.id, retained.id].sort());

  headRows = [head];
  sectionRows = [deferred];
  delete host.projectSnapshot.nativeProjects;
  const refreshedA = await listIds();
  assert.deepEqual(refreshedA.ids, [head.id, retained.id].sort());
  assert.ok(refreshedA.cursor);

  const received: string[] = [];
  await subscribeAdded((id) => received.push(id));
  const browser = await subscribe(sectionFollowArgs, () => received.push("section"));
  assert.deepEqual(browser.baseline.threadSections, [{ ...section, threadIds: [retained.id] }]);
  const firstB = await listIds();
  assert.deepEqual(firstB.ids, [head.id, retained.id].sort());
  assert.deepEqual(received, []);

  // A's private reads may cache these rows, but B hasn't paginated.
  formerHead.updatedAt += 1;
  assert.deepEqual(
    (await listIds({ includeArchived: true })).ids,
    [head.id, retained.id, archived.id, archivedViewOnly.id].sort(),
  );
  assert.deepEqual(
    (await listIds({ cursor: refreshedA.cursor })).ids,
    [formerHead.id, continuationOnly.id].sort(),
  );
  assert.deepEqual(received, []);

  host.projectSnapshot.nativeProjects = true;
  assert.deepEqual(await move({ sessionId: formerHead.id, sectionId: section.id }), {
    ok: true,
    value: { sectionId: section.id },
  });
  assert.equal(received.pop(), "section");
  assert.deepEqual(
    received.sort(),
    [formerHead.id, deferred.id, archivedViewOnly.id, continuationOnly.id].sort(),
  );
  assert.deepEqual(
    browser.updates().map(({ threadSections }) => threadSections),
    [
      [
        {
          ...section,
          threadIds: [
            retained.id,
            formerHead.id,
            deferred.id,
            archivedViewOnly.id,
            continuationOnly.id,
          ],
        },
      ],
    ],
  );
});

it("rereads section placement after an archive notification invalidates the held move snapshot", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const host = nativeCodex(new FakeChChannel());
  host.online = false;
  const { root, list, move, subscribe, subscribeAdded, workspaces } = setupSectionRpc(t, host);
  host.online = true;
  for (const listener of host.listeners) listener({ type: "connection", online: true });
  const first = host.add("native-first", root);
  const last = host.add("native-last", root);
  first.modelProvider = last.modelProvider = "openai";
  const section = { id: "research", name: "Research" };
  let members = [first, last];
  let sectionReads = 0;
  const pendingSections = Promise.withResolvers<undefined>();
  const releaseSections = Promise.withResolvers<undefined>();
  const pendingSummary = Promise.withResolvers<undefined>();
  const releaseSummary = Promise.withResolvers<undefined>();
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/thread/sections/move") {
      members = [last, first];
      return {} as T;
    }
    if (method === "codexhost/thread/sections/list") {
      const snapshot = {
        ...sectionFollowArgs,
        sections: [{ ...section, threads: members.map((row) => ({ ...row, archived: false })) }],
      };
      if (++sectionReads === 2) {
        pendingSections.resolve(undefined);
        await releaseSections.promise;
      }
      return snapshot as T;
    }
    if (method === "codexhost/harness/plugins/list") {
      pendingSummary.resolve(undefined);
      await releaseSummary.promise;
    }
    return request<T>(method, params);
  };
  assert.ok((await list()).ok);
  const browser = await subscribe(sectionFollowArgs);
  const added: string[] = [];
  await subscribeAdded((id) => added.push(id));
  const moving = move({ sessionId: last.id, sectionId: section.id, beforeSessionId: first.id });
  await pendingSections.promise;
  host.archivedIds.add(first.id);
  host.changed(first.id, "thread/archived");
  const external = host.add("external-discovered-in-fallback", root);
  members = [last, external];
  releaseSections.resolve(undefined);

  assert.equal(
    await Promise.race([pendingSummary.promise.then(() => "summary"), moving.then(() => "moved")]),
    "summary",
    "the stale move snapshot must not be reused for the full refresh",
  );
  host.archivedIds.add(external.id);
  host.changed(external.id, "thread/archived");
  releaseSummary.resolve(undefined);
  assert.deepEqual(await moving, { ok: true, value: { sectionId: section.id } });
  assert.equal(sectionReads, 3);
  assert.ok(workspaces.isArchived(first.id));
  assert.ok(workspaces.isArchived(external.id));
  assert.deepEqual(added, []);
  assert.deepEqual(browser.updates(), [
    {
      type: "threadSections",
      ...completeSectionFollow,
      threadSections: [{ ...section, threadIds: [last.id] }],
    },
  ]);
});

it("starts a section-targeted draft's Thread in that section and refuses started drafts", async (t) => {
  const host = new FakeChHost();
  const { root, rpc, list } = setupSectionRpc(t, host);
  const members: ReturnType<FakeChHost["add"]>[] = [];
  const moves: unknown[] = [];
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/thread/sections/list")
      return {
        ...sectionFollowArgs,
        sections: [{ id: "research", name: "Research", threads: members }],
      } as T;
    if (method === "codexhost/thread/sections/move") {
      moves.push(params);
      const thread = host.threads.get(String(params.threadId));
      if (thread) members.push(thread);
      return {} as T;
    }
    return request<T>(method, params);
  };
  assert.ok((await list()).ok);
  const setDraftSection = (sessionId: string, sectionId: string | null) =>
    rpc.dispatch("workspace/setDraftSection", { args: { request: { sessionId, sectionId } } });
  const create = async () => {
    const draft = await rpc.dispatch("session/create", { args: { request: { cwd: root } } });
    assert.ok(draft.ok);
    return (draft.value as { sessionId: string }).sessionId;
  };
  const prompt = async (sessionId: string) => {
    const sent = await rpc.dispatch("session/prompt", {
      args: {
        request: {
          sessionId,
          requestId: sessionId,
          content: [{ type: "text", text: "hello" }],
          mode: "queue",
        },
      },
    });
    assert.ok(sent.ok, sent.ok ? undefined : sent.error.message);
  };

  const targeted = await create();
  assert.equal((await setDraftSection(targeted, "missing")).ok, false);
  assert.deepEqual(await setDraftSection(targeted, "research"), {
    ok: true,
    value: { sectionId: "research" },
  });
  await prompt(targeted);
  for (let i = 0; i < 50 && moves.length === 0; i++) await immediate();
  const started = members[0];
  assert.ok(started && started.id !== targeted);
  assert.deepEqual(moves, [{ threadId: started.id, sectionId: "research", beforeThreadId: null }]);
  assert.equal((await setDraftSection(targeted, null)).ok, false);

  // A cleared target starts the next Thread unsectioned.
  const cleared = await create();
  assert.ok((await setDraftSection(cleared, "research")).ok);
  assert.ok((await setDraftSection(cleared, null)).ok);
  await prompt(cleared);
  for (let i = 0; i < 20; i++) await immediate();
  assert.equal(moves.length, 1);
});

it("preserves omitted, null and precise section anchors and surfaces Host owner rejection", async (t) => {
  const host = new FakeChHost();
  const { root, workspaces, rpc, list, move, subscribe } = setupSectionRpc(t, host);
  const first = host.add("first", root);
  const last = host.add("last", root);
  const outsider = host.add("outsider", root);
  const members = [first, last];
  host.projectSnapshot.sectionProjects = { research: ["project-first"] };
  const request = host.request.bind(host);
  const submitted: unknown[] = [];
  const moveReadCalls: string[] = [];
  const projects = host.projects.bind(host);
  host.projects = () => {
    moveReadCalls.push("projects");
    return projects();
  };
  const pins = host.pins.bind(host);
  host.pins = (change) => {
    moveReadCalls.push("pins");
    return pins(change);
  };
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    moveReadCalls.push(method);
    if (method === "codexhost/thread/sections/list")
      return {
        ...sectionFollowArgs,
        sections: [{ id: "research", name: "Research", threads: members }],
      } as T;
    if (method !== "codexhost/thread/sections/move") return request<T>(method, params);
    submitted.push(params);
    if (params.expectedSourceSectionId !== undefined)
      throw new RpcError("host/rejected", "Thread no longer belongs to its drag source section", {
        hostCode: -32078,
      });
    switch (params.beforeThreadId) {
      case undefined:
        break;
      case null:
        members.splice(0, 2, last, first);
        break;
      case last.id:
        members.splice(0, 2, first, last);
        break;
      default:
        throw new RpcError(
          "host/rejected",
          "Complete Thread section order is unavailable across owners",
          {
            hostCode: -32078,
          },
        );
    }
    return {} as T;
  };
  assert.ok((await list()).ok);
  const follower = await subscribe({});
  const capable = await subscribe(sectionFollowArgs);
  const workspaceId = workspaces.byPath(root)?.workspaceId;
  assert.ok(workspaceId);
  const sectionFrame = (threadIds: string[]) => ({
    type: "threadSections",
    threadSections: [{ id: "research", name: "Research", threadIds, workspaceIds: [workspaceId] }],
  });
  const toResearch = { sessionId: first.id, sectionId: "research" };
  assert.deepEqual(await move(toResearch), { ok: true, value: { sectionId: "research" } });
  assert.deepEqual(follower.updates(), []);
  moveReadCalls.length = 0;
  assert.ok((await move({ ...toResearch, beforeSessionId: null })).ok);
  assert.deepEqual(moveReadCalls, [
    "codexhost/thread/sections/move",
    "codexhost/thread/sections/list",
  ]);
  assert.ok((await move({ ...toResearch, beforeSessionId: last.id })).ok);
  const rejected = await move({ ...toResearch, beforeSessionId: outsider.id });
  assert.ok(!rejected.ok);
  assert.equal(rejected.error.code, "host/rejected");
  assert.match(rejected.error.message, /across owners/);
  for (const invalid of [
    { ...toResearch, beforeSessionId: first.id },
    { ...toResearch, beforeSessionId: 1 },
    { ...toResearch, sectionId: null, beforeSessionId: last.id },
  ]) {
    const result = await move(invalid);
    assert.ok(!result.ok);
    assert.equal(result.error.code, "workspace/section-invalid");
  }
  assert.deepEqual(submitted, [
    { threadId: first.id, sectionId: "research" },
    { threadId: first.id, sectionId: "research", beforeThreadId: null },
    { threadId: first.id, sectionId: "research", beforeThreadId: last.id },
    { threadId: first.id, sectionId: "research", beforeThreadId: outsider.id },
  ]);
  const updates = [sectionFrame([last.id, first.id]), sectionFrame([first.id, last.id])];
  assert.deepEqual(follower.updates(), updates);
  assert.deepEqual(
    capable.updates(),
    updates.map((frame) => ({ ...frame, ...completeSectionFollow })),
  );
  assert.ok((await rpc.dispatch("workspace/delete", { args: { request: { workspaceId } } })).ok);
  assert.ok((await move({ ...toResearch, beforeSessionId: null })).ok);
  const afterDelete = [{ id: "research", name: "Research", threadIds: [last.id, first.id] }];
  assert.deepEqual(follower.updates().at(-1)?.threadSections, afterDelete);
  assert.deepEqual((await subscribe(sectionFollowArgs)).baseline.threadSections, afterDelete);

  const recreated = await rpc.dispatch("workspace/create", { args: { request: { path: root } } });
  assert.ok(recreated.ok);
  const newWorkspaceId = workspaces.byPath(root)?.workspaceId;
  assert.ok(newWorkspaceId);
  assert.notEqual(newWorkspaceId, workspaceId);
  assert.ok((await move({ ...toResearch, beforeSessionId: last.id })).ok);
  const afterRecreate = [
    {
      id: "research",
      name: "Research",
      threadIds: [first.id, last.id],
      workspaceIds: [newWorkspaceId],
    },
  ];
  assert.deepEqual(follower.updates().at(-1)?.threadSections, afterRecreate);
  assert.deepEqual(capable.updates().at(-1)?.threadSections, afterRecreate);
  assert.deepEqual((await subscribe(sectionFollowArgs)).baseline.threadSections, afterRecreate);

  const staleDrop = await move({
    sessionId: first.id,
    sectionId: null,
    expectedSourceSectionId: "previous-section",
  });
  assert.ok(!staleDrop.ok);
  assert.match(staleDrop.error.message, /drag source section/);
  assert.deepEqual(submitted.at(-1), {
    threadId: first.id,
    sectionId: null,
    expectedSourceSectionId: "previous-section",
  });
  assert.deepEqual(capable.updates().at(-1)?.threadSections, afterRecreate);
});

it("places Desktop's section projects as their root Workspaces in Desktop order", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-section-projects-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const folder = (name: string) => join(root, name);
  const host = new FakeChHost();
  host.add("alpha-thread", folder("alpha"));
  host.add("beta-thread", folder("beta"));
  host.add("loose-thread", folder("loose"));
  // A project may list folders that other projects are named after.
  host.projectSnapshot.projects.push({
    id: "multi",
    name: "Multi",
    rootPaths: [folder("multi"), folder("shared"), folder("loose"), folder("alpha")],
  });
  host.projectSnapshot.sectionProjects = {
    papers: ["multi", "project-beta-thread", "project-alpha-thread", "remote-only"],
  };
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> =>
    method === "codexhost/thread/sections/list"
      ? ({
          sections: [
            { id: "papers", name: "Papers", threads: [] },
            { id: "other", name: "Other", threads: [] },
          ],
        } as T)
      : request<T>(method, params);
  const workspaces = new Workspaces(new DataDir(root), root);
  const sessions = new ChSessions(host, workspaces, new EventHub(root));
  t.after(() => sessions.close());
  let follow: StreamHandler | undefined;
  class WorkspaceStreams extends StreamRegistry {
    override register(name: string, callback: StreamHandler) {
      super.register(name, callback);
      if (name === "workspace/follow") follow = callback;
    }
  }
  const rpc = new RpcRegistry();
  const streams = new WorkspaceStreams();
  workspaces.register(rpc, streams);
  sessions.register(rpc, streams);
  const listed = await rpc.dispatch("session/list", { args: {} });
  assert.ok(listed.ok, listed.ok ? undefined : listed.error.message);
  const frames: unknown[] = [];
  await follow?.(
    {},
    {
      id: "workspace",
      closed: false,
      push: (frame) => frames.push(frame),
      end: () => {},
      fail: (code, message) => {
        throw new Error(`${code} ${message}`);
      },
      onClose: () => {},
    },
  );
  const idOf = (name: string) => workspaces.byPath(folder(name))?.workspaceId;
  assert.deepEqual((frames[0] as { value: { threadSections: unknown } }).value.threadSections, [
    {
      id: "papers",
      name: "Papers",
      threadIds: [],
      // A folder named after a project takes that project's place: `alpha` follows its own
      // project, and `loose` stays with its unsectioned one. `shared` is nobody's first root.
      workspaceIds: [idOf("multi"), idOf("shared"), idOf("beta"), idOf("alpha")],
    },
    { id: "other", name: "Other", threadIds: [] },
  ]);
});

it("resolves an existing unbound draft summary without native reads, then follows its bound alias", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-direct-draft-"));
  const host = new FakeChHost();
  host.add("unrelated", root);
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(async () => {
    await sessions.close();
    rmSync(root, { recursive: true, force: true });
  });
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  sessions.registerCommands(rpc);
  const call = async <T>(method: string, args: object): Promise<T> => {
    const result = await rpc.dispatch(method, { args });
    assert.ok(result.ok, result.ok ? undefined : result.error.message);
    return result.value as T;
  };
  interface Summary {
    sessionId: string;
    blank: boolean;
    cwd?: string;
    projections: { values: Record<string, unknown> };
  }
  const draft = await call<{ sessionId: string }>("session/create", { request: { cwd: root } });
  assert.match(draft.sessionId, /^draft-[0-9a-f-]+$/u);
  const projectless = await call<{ sessionId: string }>("session/create", { request: {} });
  await call("commands/execute", { agentId: draft.sessionId, line: "/permission auto" });
  const controls = t.mock.method(sessions.catalog, "inspect", async () => {
    throw new Error("Draft controls must not be read for a summary");
  });
  const projects = t.mock.method(host, "projects", async () => {
    throw new Error("Projects must not be read for a direct summary");
  });
  host.requests.length = 0;
  const direct = await call<{ items: Summary[] }>("session/list", {
    request: { sessionId: draft.sessionId },
  });
  assert.equal(direct.items.length, 1);
  assert.equal(direct.items[0]?.sessionId, draft.sessionId);
  assert.equal(direct.items[0]?.blank, true);
  assert.equal(direct.items[0]?.cwd, root);
  assert.deepEqual(direct.items[0]?.projections.values.harnessIdentity, {
    id: "fake",
    name: "CH Harness",
  });
  assert.equal(direct.items[0]?.projections.values.nativePermissions, undefined);
  assert.equal(direct.items[0]?.projections.values.permissions, undefined);
  const loose = await call<{ items: Summary[] }>("session/list", {
    request: { sessionId: projectless.sessionId },
  });
  assert.deepEqual(
    loose.items.map((row) => ({ id: row.sessionId, blank: row.blank, cwd: row.cwd })),
    [{ id: projectless.sessionId, blank: true, cwd: undefined }],
  );
  assert.equal(
    host.requests.length,
    0,
    "an unbound draft never requests native ownership, thread/read or the catalog",
  );
  assert.equal(controls.mock.callCount(), 0);
  assert.equal(projects.mock.callCount(), 0);
  assert.equal(host.threads.size, 1, "summary recovery must not create a native Thread");

  controls.mock.restore();
  await call("session/prompt", {
    request: {
      sessionId: draft.sessionId,
      content: [{ type: "text", text: "first message" }],
      mode: "queue",
    },
  });
  const start = host.requests.find((req) => req.method === "thread/start");
  assert.ok(start);
  assert.equal(
    decodeHarnessPluginRoute(start.params.model)?.permissionModeId,
    "auto",
    "reading the summary preserves the draft's selected permission mode",
  );
  const canonical = [...host.threads.keys()].find((id) => id !== "unrelated");
  assert.ok(canonical);
  host.requests.length = 0;
  const bound = await call<{ items: Summary[] }>("session/list", {
    request: { sessionId: draft.sessionId },
  });
  assert.deepEqual(
    bound.items.map((row) => ({ id: row.sessionId, blank: row.blank })),
    [{ id: canonical, blank: false }],
  );
  assert.deepEqual(
    host.requests.map((req) => ({
      method: req.method,
      threadId: req.params.threadId,
      ...(req.params.threadIds ? { threadIds: req.params.threadIds } : {}),
    })),
    [
      { method: "codexhost/thread/tree/read", threadId: undefined },
      { method: "codexhost/thread/ownership/list", threadId: undefined, threadIds: [canonical] },
      { method: "thread/read", threadId: canonical },
    ],
  );
  assert.equal(projects.mock.callCount(), 0);
});

it("projects imported branch provenance in both list rows and opened history", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-import-source-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChHost();
  const branch = host.add("imported-branch", root);
  const source = { harnessId: "pi", nativeSessionId: "native-source" };
  branch.codexhostImportSource = source;
  host.add("original-session", root);
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  const list = await rpc.dispatch("session/list", { args: {} });
  assert.ok(list.ok);
  const { items } = list.value as {
    items: Array<{
      sessionId: string;
      projections: { values: Record<string, unknown> };
    }>;
  };
  assert.deepEqual(
    items.find((item) => item.sessionId === branch.id)?.projections.values.codexhostImportSource,
    source,
  );
  assert.equal(
    items.find((item) => item.sessionId === "original-session")?.projections.values
      .codexhostImportSource,
    null,
  );
  assert.equal(
    host.requests.some((request) => request.method === "thread/read"),
    false,
  );
  const opened = await rpc.dispatch("session/projections", {
    args: { request: { sessionId: branch.id } },
  });
  assert.ok(opened.ok);
  assert.deepEqual(
    (opened.value as { values: Record<string, unknown> }).values.codexhostImportSource,
    source,
  );
});

it("searches the displayed title at every fallback level", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-title-search-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChHost();
  host.add("named", join(root, "project"), " Named title ");
  host.add("preview", join(root, "project"), "").preview = " First prompt ";
  host.add("whitespace", join(root, "project"), " \n ").preview = " Another prompt ";
  host.add("directory", join(root, "fallback-directory"), "");
  host.add("id-fallback", "", "", false);
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  const list = await rpc.dispatch("session/list", { args: {} });
  assert.ok(list.ok);
  const { items } = list.value as {
    items: Array<{ sessionId: string; projections: { values: { title: string } } }>;
  };
  assert.deepEqual(
    items.map((item) => item.projections.values.title).sort(),
    ["Named title", "First prompt", "Another prompt", "fallback-directory", "id-fallback"].sort(),
  );
  for (const item of items) {
    const title = item.projections.values.title;
    const result = await rpc.dispatch("session/search", {
      args: { request: { query: title.toUpperCase() } },
    });
    assert.ok(result.ok);
    assert.deepEqual(result.value, {
      items: [{ sessionId: item.sessionId, snippet: title }],
      hasMore: false,
    });
  }
});

it("rejects a late Web steer when CH is already idle", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-late-steer-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChHost();
  host.add("idle-thread", root);
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  const result = await rpc.dispatch("session/prompt", {
    args: {
      request: {
        sessionId: "idle-thread",
        requestId: "late-steer",
        content: [{ type: "text", text: "keep this message" }],
        mode: "steer",
      },
    },
  });
  assert.equal(result.ok, false);
  assert.equal(result.error.code, "remote/turn-changed");
  assert.equal(
    host.requests.some((request) => request.method.startsWith("turn/")),
    false,
  );
});

it("binds local Web steer to the displayed Turn and a supporting external Host", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-strict-steer-"));
  const host = new FakeChHost();
  const thread = host.add("active-thread", root);
  thread.status = { type: "active" };
  thread.turns.push({ id: "current-turn", status: "inProgress", items: [] });
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(async () => {
    await sessions.close();
    rmSync(root, { recursive: true, force: true });
  });
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  const steer = (expectedTurnId: string) =>
    rpc.dispatch("session/prompt", {
      args: {
        request: {
          sessionId: thread.id,
          requestId: "message",
          content: [{ type: "text", text: "keep this message" }],
          mode: "steer",
          expectedTurnId,
          composerSuggestions: false,
        },
      },
    });

  const changed = await steer("previous-turn");
  assert.equal(changed.ok, false);
  assert.equal(changed.error.code, "remote/turn-changed");
  const unsupported = await steer("current-turn");
  assert.equal(unsupported.ok, false);
  assert.equal(unsupported.error.code, "remote/steer-unavailable");
  assert.deepEqual(
    host.requests.filter(({ method }) => method.startsWith("turn/")),
    [],
  );

  thread[THREAD_STEER_STRICT_TARGET_FIELD] = true;
  const compactionItem = {
    id: "compact-item",
    type: "contextCompaction",
    status: "inProgress",
  };
  thread.turns.at(-1)!.items.push(compactionItem);
  const compactingSteer = await steer("current-turn");
  assert.equal(compactingSteer.ok, false);
  assert.equal(compactingSteer.error.code, "session/busy");
  assert.deepEqual(
    host.requests.filter(({ method }) => method.startsWith("turn/")),
    [],
  );

  compactionItem.status = "completed";
  assert.deepEqual(await steer("current-turn"), { ok: true, value: { accepted: true } });
  assert.deepEqual(
    host.requests.filter(({ method }) => method.startsWith("turn/")),
    [
      {
        method: "turn/steer",
        params: {
          threadId: thread.id,
          expectedTurnId: "current-turn",
          clientUserMessageId: "message",
          codexhostSteerStrictTarget: true,
          composerSuggestions: false,
          input: [{ type: "text", text: "keep this message", text_elements: [] }],
        },
      },
    ],
  );
});

it("states the suggestion switch from the first message on, but only where suggestions are allowed", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-suggestion-switch-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChHost();
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  const draft = await rpc.dispatch("session/create", { args: { request: { cwd: root } } });
  assert.ok(draft.ok);
  const { sessionId } = draft.value as { sessionId: string };
  const send = async (allowed: boolean | undefined, switchedOn?: boolean) => {
    const request = {
      sessionId,
      content: [{ type: "text", text: "hello" }],
      mode: "queue",
      ...(switchedOn === undefined ? {} : { composerSuggestions: switchedOn }),
    };
    const none = undefined;
    const sent = await rpc.dispatch(
      "session/prompt",
      { args: { request } },
      ...([none, none, false, none, none, none, allowed] as const),
    );
    assert.ok(sent.ok);
    return host.requests.findLast(({ method }) => method === "turn/start")?.params
      .composerSuggestions;
  };
  assert.equal(await send(true, true), true);
  // Safe mode or an unknown remote user: a process that already generates them must stop.
  assert.equal(await send(false, true), false);
  assert.equal(await send(undefined, true), false);
  assert.equal(await send(true, false), false);
  assert.equal(await send(true), undefined);
});

it("shares one native history read across concurrent browser consumers", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-read-sharing-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChHost();
  host.add("history", root);
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  await rpc.dispatch("session/list", { args: {} });
  const replies = await Promise.all(
    [1, 2, 3].map(() =>
      rpc.dispatch("session/projections", { args: { request: { sessionId: "history" } } }),
    ),
  );
  assert.ok(replies.every((reply) => reply.ok));
  assert.equal(host.requests.filter((request) => request.method === "thread/turns/list").length, 1);
});

it("reuses idle history and does not wait for Harness configuration", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-fast-history-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChHost();
  host.add("history", root);
  const request = host.request.bind(host);
  let release!: () => void;
  const configuration = new Promise<void>((resolve) => {
    release = resolve;
  });
  t.after(() => release());
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/harness/inspect") await configuration;
    return request<T>(method, params);
  };
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  await rpc.dispatch("session/list", { args: {} });
  const read = () =>
    rpc.dispatch("session/projections", { args: { request: { sessionId: "history" } } });
  let timeout: NodeJS.Timeout | undefined;
  const result = await Promise.race([
    read(),
    new Promise<never>((_, reject) => {
      timeout = setTimeout(
        () => reject(new Error("History is blocked by Harness configuration")),
        500,
      );
    }),
  ]).finally(() => clearTimeout(timeout));
  assert.ok(result.ok);
  release();
  assert.ok((await read()).ok);
  assert.equal(host.requests.filter((r) => r.method === "thread/turns/list").length, 1);
  const row = host.threads.get("history");
  assert.ok(row);
  row.updatedAt += 1;
  await rpc.dispatch("session/list", { args: {} });
  assert.ok((await read()).ok);
  assert.equal(host.requests.filter((r) => r.method === "thread/turns/list").length, 2);
});

it("does not create project groups from auto-assigned cwd alone", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-cwd-filter-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChHost();
  host.add("auto-thread", join(root, "generated-unselected-directory"), "Unselected", false);
  const workspaces = new Workspaces(new DataDir(root), root);
  const original = workspaces.attachReferencedSession(
    "auto-thread",
    join(root, "generated-unselected-directory"),
  );
  assert.ok(original);
  delete original.origin;
  const sessions = new ChSessions(host, workspaces, new EventHub(root));
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  const result = await rpc.dispatch("session/list", { args: {} });
  assert.ok(result.ok);
  assert.ok(workspaces.get(original.workspaceId), "Existing navigation data is not deleted");
  assert.ok(!workspaces.list().some((folder) => folder.workspaceId === original.workspaceId));
  assert.equal(
    workspaces.ownerOf("auto-thread"),
    undefined,
    "An execution cwd is not evidence of a selected project",
  );
});

it("workspace mirror: saves complete multi-member groups once and repeats without writes or frames", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-workspace-mirror-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChHost();
  for (let i = 0; i < 12; i++) host.add(`thread-${i}`, join(root, `project-${i % 2}`));
  const data = new DataDir(root);
  const workspaces = new Workspaces(data, root);
  const sessions = new ChSessions(host, workspaces, new EventHub(root));
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  const streams = new StreamRegistry();
  let follow: StreamHandler | undefined;
  const register = streams.register.bind(streams);
  streams.register = (name, handler) => {
    if (name === "workspace/follow") follow = handler;
    register(name, handler);
  };
  workspaces.register(rpc, streams);
  sessions.register(rpc, streams);
  const frames: unknown[] = [];
  assert.ok(follow);
  await follow(
    {},
    {
      id: "workspaces",
      closed: false,
      push: (frame) => frames.push(structuredClone(frame)),
      end() {},
      fail() {},
      onClose() {},
    },
  );
  frames.length = 0;
  const writes = t.mock.method(data, "writeJson");
  assert.ok((await rpc.dispatch("session/list", { args: {} })).ok);
  assert.equal(writes.mock.callCount(), 1);
  const items = workspaces.list();
  assert.equal(items.length, 2);
  for (const workspace of items) {
    assert.deepEqual(
      workspace.sessionIds,
      [...host.threads.values()]
        .filter((thread) => thread.cwd === workspace.path)
        .map((thread) => thread.id),
    );
    assert.equal(existsSync(workspace.path), false);
  }
  assert.deepEqual(data.readJson("workspaces.json", { items: [] }).items, items);
  assert.deepEqual(frames, [
    ...items.map((workspace) => ({ type: "upsert", workspace })),
    { type: "order", workspaceIds: items.map((workspace) => workspace.workspaceId) },
  ]);
  writes.mock.resetCalls();
  frames.length = 0;
  assert.ok((await rpc.dispatch("session/list", { args: {} })).ok);
  assert.equal(writes.mock.callCount(), 0);
  assert.deepEqual(frames, []);
  assert.deepEqual(workspaces.list(), items);
});

it("workspace mirror: preserves Web information and identities across native title and root changes", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-workspace-regroup-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const firstRoot = join(root, "first");
  const secondRoot = join(root, "second");
  const host = new FakeChHost();
  const moving = host.add("moving", join(root, "outside-worktree"), "Moving", false);
  host.add("second-root", join(secondRoot, "nested"), "Second", false);
  host.add("projectless", root, "No project", false);
  host.add("web-session", root, "Web session");
  const project = { id: "project", name: "Native title", rootPaths: [firstRoot, secondRoot] };
  host.projectSnapshot.projects.push(project);
  Object.assign(host.projectSnapshot.assignments, {
    moving: project.id,
    "second-root": project.id,
  });
  const data = new DataDir(root);
  const workspaces = new Workspaces(data, root);
  const rpc = new RpcRegistry();
  const streams = new StreamRegistry();
  let follow: StreamHandler | undefined;
  const register = streams.register.bind(streams);
  streams.register = (name, handler) => {
    if (name === "workspace/follow") follow = handler;
    register(name, handler);
  };
  workspaces.register(rpc, streams);
  const explicit = workspaces.create(root).workspace;
  workspaces.attachSession("manual-session", explicit.workspaceId, root);
  workspaces.attachSession("projectless", explicit.workspaceId, root);
  workspaces.attachSession("web-session", explicit.workspaceId, root);
  assert.ok(
    (
      await rpc.dispatch("workspace/rename", {
        args: { request: { workspaceId: explicit.workspaceId, title: "My workspace" } },
      })
    ).ok,
  );
  const savedExplicit = structuredClone(explicit);
  const sessions = new ChSessions(host, workspaces, new EventHub(root));
  t.after(() => sessions.close());
  sessions.register(rpc, streams);
  assert.ok((await rpc.dispatch("session/list", { args: {} })).ok);
  const first = workspaces.byPath(firstRoot);
  const second = workspaces.byPath(secondRoot);
  assert.ok(first && second);
  assert.equal(first.title, "Native title", "the project's first root keeps the project name");
  assert.equal(second.title, "second", "extra roots fall back to their folder name");
  assert.deepEqual(
    first.sessionIds,
    ["moving"],
    "an assigned root-external worktree uses its project",
  );
  assert.deepEqual(second.sessionIds, ["second-root"]);
  const frames: unknown[] = [];
  assert.ok(follow);
  await follow(
    {},
    {
      id: "workspaces",
      closed: false,
      push: (frame) => frames.push(structuredClone(frame)),
      end() {},
      fail() {},
      onClose() {},
    },
  );
  frames.length = 0;
  const writes = t.mock.method(data, "writeJson");
  moving.cwd = join(secondRoot, "worktree");
  project.name = "Renamed native project";
  assert.ok((await rpc.dispatch("session/list", { args: {} })).ok);
  assert.equal(writes.mock.callCount(), 1);
  assert.deepEqual(workspaces.get(explicit.workspaceId), savedExplicit);
  assert.deepEqual(
    workspaces.list().find((workspace) => workspace.workspaceId === explicit.workspaceId)
      ?.sessionIds,
    savedExplicit.sessionIds.filter((id) => id !== "projectless"),
  );
  const updated = workspaces.byPath(secondRoot);
  assert.ok(updated);
  assert.equal(updated.workspaceId, second.workspaceId);
  assert.equal(updated.createdAt, second.createdAt);
  assert.equal(updated.title, "second", "extra roots keep their folder name after a rename");
  assert.deepEqual(updated.sessionIds, ["second-root", "moving"]);
  const firstProject = workspaces
    .list()
    .find((workspace) => workspace.workspaceId === first.workspaceId);
  assert.ok(firstProject, "complete project definitions survive without loaded members");
  assert.equal(firstProject.title, project.name);
  assert.deepEqual(firstProject.sessionIds, []);
  assert.deepEqual(frames, [
    { type: "upsert", workspace: firstProject },
    { type: "upsert", workspace: updated },
  ]);
  writes.mock.resetCalls();
  frames.length = 0;
  workspaces.syncReferencedSessions([], new Map([["projectless", undefined]]));
  assert.equal(writes.mock.callCount(), 0, "reference-only changes need no disk write");
  const visibleExplicit = workspaces
    .list()
    .find((workspace) => workspace.workspaceId === explicit.workspaceId);
  assert.deepEqual(visibleExplicit?.sessionIds, savedExplicit.sessionIds);
  assert.deepEqual(frames, [
    { type: "remove", workspaceId: first.workspaceId },
    { type: "remove", workspaceId: second.workspaceId },
    { type: "upsert", workspace: visibleExplicit },
    { type: "order", workspaceIds: [explicit.workspaceId] },
  ]);
});

it("workspace mirror: disambiguates conflicting project root titles", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-workspace-title-conflict-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = new DataDir(root);
  const workspaces = new Workspaces(data, root);
  const projectRoot = join(root, "app");
  const extraRoot = join(root, "other", "app");
  const legacyWeb = workspaces.create(extraRoot, true).workspace;
  workspaces.selectReferenceWorkspace(extraRoot);
  workspaces.syncReferencedSessions([], new Map(), new Set(), [
    { name: "app", rootPaths: [projectRoot, extraRoot] },
  ]);
  assert.equal(
    workspaces.byPath(projectRoot)?.title,
    "app",
    "the project's first root keeps the project name",
  );
  assert.equal(
    workspaces.byPath(extraRoot)?.title,
    extraRoot,
    "a conflicting root falls back to its full path",
  );
  assert.equal(
    workspaces.byPath(extraRoot)?.workspaceId,
    legacyWeb.workspaceId,
    "the pre-existing Web workspace keeps its identity",
  );
});

it("workspace mirror: migrates legacy project names on Web roots and preserves custom titles", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-workspace-legacy-title-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = new DataDir(root);
  const workspaces = new Workspaces(data, root);
  const firstRoot = join(root, "first");
  const extraRoot = join(root, "extra");
  const customRoot = join(root, "custom");
  const project = { name: "Native project", rootPaths: [firstRoot, extraRoot, customRoot] };
  for (const path of project.rootPaths) {
    workspaces.attachReferencedSession(`thread-${path}`, path, project.name);
    workspaces.selectReferenceWorkspace(path);
  }
  const custom = workspaces.byPath(customRoot);
  assert.ok(custom);
  custom.title = "My custom title";
  const original = workspaces.byPath(extraRoot);
  assert.ok(original);
  const before = structuredClone(original);
  workspaces.syncReferencedSessions([], new Map(), new Set(), [project]);
  const migrated = workspaces.byPath(extraRoot);
  assert.ok(migrated);
  assert.equal(migrated.title, "extra");
  assert.equal(migrated.workspaceId, before.workspaceId);
  assert.equal(migrated.createdAt, before.createdAt);
  assert.deepEqual(migrated.sessionIds, before.sessionIds);
  assert.equal(workspaces.byPath(firstRoot)?.title, project.name);
  assert.equal(workspaces.byPath(customRoot)?.title, "My custom title");
  assert.equal(new Workspaces(data, root).byPath(extraRoot)?.title, "extra");
  const writes = t.mock.method(data, "writeJson");
  workspaces.syncReferencedSessions([], new Map(), new Set(), [project]);
  assert.equal(writes.mock.callCount(), 0, "the migration is idempotent");
});

it("workspace mirror: migrates the default title a shared folder got from any project", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-workspace-shared-title-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const workspaces = new Workspaces(new DataDir(root), root);
  const notes = join(root, "shared", "notes");
  const kept = join(root, "shared", "kept");
  mkdirSync(notes, { recursive: true });
  mkdirSync(kept, { recursive: true });
  // Created in Web with their folder names, the default an older build gave non-first roots.
  assert.equal(workspaces.create(notes).workspace.title, "notes");
  const custom = workspaces.create(kept).workspace;
  custom.title = "Reading list";
  workspaces.syncReferencedSessions([], new Map(), new Set(), [
    { name: "one", rootPaths: [join(root, "one"), notes, kept] },
    { name: "Notebook", rootPaths: [notes] },
    { name: "Archive", rootPaths: [kept] },
  ]);
  assert.equal(workspaces.byPath(notes)?.title, "Notebook");
  assert.equal(workspaces.byPath(kept)?.title, "Reading list");
});

it("workspace mirror: keeps a deleted Desktop workspace out of Web until explicitly added", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-workspace-delete-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = new DataDir(join(root, "web"));
  const cwd = join(root, "project");
  mkdirSync(cwd);
  const host = new FakeChHost();
  const thread = structuredClone(host.add("native-thread", cwd));
  const projects = await host.projects();
  const workspaces = new Workspaces(data, cwd, true);
  const sessions = new ChSessions(host, workspaces, new EventHub(data.root));
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  const streams = new StreamRegistry();
  workspaces.register(rpc, streams);
  sessions.register(rpc, streams);

  assert.ok((await rpc.dispatch("session/list", { args: {} })).ok);
  const original = workspaces.ownerOf(thread.id);
  assert.ok(original);
  assert.deepEqual(
    await rpc.dispatch("workspace/delete", {
      args: { request: { workspaceId: original.workspaceId } },
    }),
    { ok: true, value: { deleted: true } },
  );
  const refreshed = await rpc.dispatch("session/list", { args: {} });
  assert.ok(refreshed.ok);
  const { items } = refreshed.value as { items: Array<{ sessionId: string; cwd: string }> };
  assert.equal(items.find((item) => item.sessionId === thread.id)?.cwd, cwd);
  assert.deepEqual(workspaces.list(), []);
  assert.equal(workspaces.ownerOf(thread.id), undefined);
  assert.deepEqual(await host.projects(), projects);
  assert.deepEqual(host.threads.get(thread.id), thread);
  assert.ok(existsSync(cwd));

  const reopened = new Workspaces(data, cwd, true);
  const reopenedRpc = new RpcRegistry();
  reopened.register(reopenedRpc, new StreamRegistry());
  assert.deepEqual(await reopenedRpc.dispatch("workspace/initializeDefault", { args: {} }), {
    ok: true,
    value: null,
  });
  const references = [{ sessionId: thread.id, cwd }];
  const groups = new Map([[thread.id, cwd]]);
  reopened.syncReferencedSessions(references, groups, new Set(), projects.projects);
  reopened.selectReferenceWorkspace(cwd);
  reopened.attachReferencedSession("draft-already-open", cwd);
  assert.deepEqual(reopened.list(), []);

  assert.ok(
    (await reopenedRpc.dispatch("workspace/create", { args: { request: { path: cwd } } })).ok,
  );
  const restored = new Workspaces(data, cwd, true);
  restored.syncReferencedSessions(references, groups, new Set(), projects.projects);
  assert.equal(restored.ownerOf(thread.id)?.path, cwd);
});

it("reuses native projects and refuses duplicate or unchecked Desktop project paths", async (t) => {
  const host = new FakeChHost();
  const { root, workspaces, rpc } = setupSectionRpc(t, host, { projectCommands: true });
  const a = join(root, "a");
  const b = join(root, "b");
  const fresh = join(root, "fresh");
  for (const directory of [a, b, fresh]) mkdirSync(directory);
  host.projectSnapshot.nativeProjects = true;
  host.projectSnapshot.projects = [{ id: "native-a", name: "A", rootPaths: [a] }];
  const legacy = {
    projects: [
      { id: "legacy-a", name: "A", rootPaths: [a] },
      { id: "legacy-b", name: "B", rootPaths: [root, `${b}${sep}.${sep}`] },
    ],
    assignments: {},
    projectless: [],
    pinned: [],
  };
  const unavailable = new RpcError("host/rejected", "Desktop workspace metadata is unavailable");
  let legacyReadError: RpcError | undefined;
  const createRoots: unknown[] = [];
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/workspace/read") {
      assert.deepEqual(params, {});
      if (legacyReadError) throw legacyReadError;
      return legacy as T;
    }
    if (method === "project/create") {
      createRoots.push(params.roots);
      const project = {
        id: "native-new",
        name: String(params.name),
        rootPaths: (params.roots as Array<{ path: string }>).map(({ path }) => path),
      };
      host.projectSnapshot.projects.push(project);
      return { project } as T;
    }
    return request<T>(method, params);
  };
  const create = (path: string) =>
    rpc.dispatch("workspace/create", { args: { request: { path } } });

  const conflict = await create(b);
  assert.ok(!conflict.ok);
  assert.equal(conflict.error.code, "workspace/legacy-project-conflict");
  assert.deepEqual(conflict.error.details, { path: b });
  assert.deepEqual(
    workspaces.list().map(({ path }) => path),
    [a],
  );
  assert.deepEqual(createRoots, []);

  legacyReadError = unavailable;
  assert.deepEqual(await create(a), {
    ok: true,
    value: { workspace: workspaces.byExactPath(a), created: false },
  });
  assert.deepEqual(await create(fresh), {
    ok: false,
    error: { code: unavailable.code, message: unavailable.message, details: {} },
  });
  assert.equal(workspaces.byExactPath(fresh), undefined);
  assert.deepEqual(createRoots, []);

  legacyReadError = undefined;
  const created = await create(fresh);
  const workspace = workspaces.byExactPath(fresh);
  assert.equal(workspace?.projectId, "native-new");
  assert.deepEqual(created, { ok: true, value: { workspace, created: true } });
  assert.deepEqual(createRoots, [[{ path: fresh }]]);
});

it("advertises support for the read-only empty native catalog fallback to the shared Host", async (t) => {
  const directory = mkdtempSync(join(tmpdir(), "ch-workspace-capability-"));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const host = new FakeChChannel();
  const channel = await startFakeChChannel(host, directory, "service");
  t.after(() => channel.close());
  const client = await createChHostClient({ directory });
  t.after(() => client.close());

  await client.projects(["thread"]);
  assert.deepEqual(
    host.requests.filter(({ method }) => method === "codexhost/workspace/read"),
    [
      {
        method: "codexhost/workspace/read",
        params: { threadIds: ["thread"], nativeProjects: true, allowEmptyNativeFallback: true },
      },
    ],
  );
});

it("retains native rows when the catalog is unavailable and clears them after the last deletion", async (t) => {
  const host = new FakeChHost();
  const { root, workspaces, list, rpc, subscribe } = setupSectionRpc(t, host, {
    projectCommands: true,
  });
  const path = join(root, "project");
  const native = { id: "native", name: "Native", rootPaths: [path] };
  const legacy = { id: "legacy", name: "Desktop", rootPaths: [path] };
  const row = host.add("worktree-thread", join(root, "outside-worktree"), "Worktree", false);
  const section = { id: "research", name: "Research" };
  Object.assign(host.projectSnapshot, {
    nativeProjects: true,
    projects: [native],
    assignments: { [row.id]: native.id },
    projectless: [],
    pinnedProjects: [native.id],
    sectionProjects: { [section.id]: [native.id] },
  });
  const legacyRead = {
    projects: [legacy],
    assignments: { [row.id]: legacy.id },
    projectless: [],
    pinnedProjects: [legacy.id],
    sectionProjects: { [section.id]: [legacy.id] },
  };
  let sectionThreads: Array<{ id: string }> = [];
  const nativeProjects = host.projects.bind(host);
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/thread/sections/list") {
      return { sections: [{ ...section, threads: sectionThreads }] } as T;
    }
    if (method === "project/delete") {
      assert.deepEqual(params, { projectId: native.id });
      sectionThreads = [{ id: row.id }];
      host.projects = async () => ({ ...legacyRead, nativeProjectsEmpty: true });
      return {} as T;
    }
    return request<T>(method, params);
  };

  assert.ok((await list()).ok);
  const workspace = workspaces.ownerOf(row.id);
  assert.ok(workspace);
  assert.deepEqual(workspaces.pinnedWorkspaceIds(), [workspace.workspaceId]);
  assert.deepEqual((await subscribe({})).baseline.threadSections, [
    { ...section, threadIds: [], workspaceIds: [workspace.workspaceId] },
  ]);

  host.projects = async () => legacyRead;
  assert.ok((await list()).ok);
  assert.deepEqual(workspaces.list(), [workspace]);
  assert.deepEqual(workspaces.pinnedWorkspaceIds(), [workspace.workspaceId]);
  assert.equal(workspaces.ownerOf(row.id)?.workspaceId, workspace.workspaceId);

  host.projects = nativeProjects;
  assert.deepEqual(
    await rpc.dispatch("workspace/delete", {
      args: { request: { workspaceId: workspace.workspaceId } },
    }),
    { ok: true, value: { deleted: true } },
  );
  assert.deepEqual(workspaces.list(), []);
  assert.deepEqual(workspaces.pinnedWorkspaceIds(), []);
  assert.equal(workspaces.byExactPath(path), undefined);
  assert.equal(workspaces.ownerOf(row.id), undefined);
  assert.deepEqual((await subscribe({})).baseline.threadSections, [
    { ...section, threadIds: [row.id] },
  ]);
});

it("shares native project changes and keeps removed projects' sessions in the Web catalog", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-native-project-sync-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const cwd = join(root, "folder");
  mkdirSync(cwd);
  const host = new FakeChHost();
  host.projectSnapshot.nativeProjects = true;
  host.projectSnapshot.projects = [
    { id: "owned", name: "Desktop", rootPaths: [`${cwd}${sep}`, join(root, "second")] },
  ];
  const selected = host.add("selected", join(root, "worktree"), "Selected", false);
  selected.projectId = "owned";
  host.add("migrated", cwd, "Migrated", false);
  host.projectSnapshot.assignments.migrated = "owned";
  host.add("unassigned", cwd, "Unassigned", false);
  host.add("rooted", cwd, "Rooted", false);
  host.add("child-folder", join(cwd, "src"), "Child folder", false);
  host.projectSnapshot.projectless = ["unassigned"];
  const data = new DataDir(join(root, "web"));
  const workspaces = new Workspaces(data, cwd, true);
  workspaces.create(cwd); // An older Web row for the same folder has a different identity.
  const sessions = new ChSessions(host, workspaces, new EventHub(data.root));
  t.after(() => sessions.close());
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "project/create") {
      const project = {
        id: "created",
        name: String(params.name),
        rootPaths: (params.roots as Array<{ path: string }>).map((entry) => entry.path),
      };
      host.projectSnapshot.projects.push(project);
      return { project } as T;
    }
    if (method === "project/update") {
      const project = host.projectSnapshot.projects.find((item) => item.id === params.projectId);
      assert.ok(project);
      project.name = String(params.name);
      return { project } as T;
    }
    if (method === "project/delete") {
      host.projectSnapshot.projects = host.projectSnapshot.projects.filter(
        (item) => item.id !== params.projectId,
      );
      selected.projectId = null;
      return {} as T;
    }
    return request<T>(method, params);
  };
  const rpc = new RpcRegistry();
  const streams = new StreamRegistry();
  workspaces.register(
    rpc,
    streams,
    nativeProjectCommands(
      host,
      workspaces,
      () => sessions.refreshProjects(),
      (sessionId, projectId) => sessions.assignNativeProject(sessionId, projectId),
    ),
  );
  sessions.register(rpc, streams);
  const call = async (method: string, params = {}) => {
    const reply = await rpc.dispatch(method, { args: { request: params } });
    assert.ok(reply.ok, reply.ok ? undefined : reply.error.message);
    return reply.value;
  };
  await call("session/list");
  assert.equal(workspaces.list().length, 1, "Native multi-root projects use one row");
  const original = workspaces.ownerOf("selected");
  assert.ok(original);
  const reopened = (await call("workspace/create", { path: cwd })) as {
    workspace: { workspaceId: string };
    created: boolean;
  };
  assert.equal(reopened.created, false);
  assert.equal(reopened.workspace.workspaceId, original.workspaceId);
  assert.equal(workspaces.ownerOf("migrated")?.workspaceId, original.workspaceId);
  assert.equal(workspaces.ownerOf("rooted")?.workspaceId, original.workspaceId);
  assert.equal(workspaces.ownerOf("child-folder"), undefined);
  assert.equal(
    workspaces.ownerOf("unassigned"),
    undefined,
    "Threads moved out of projects stay out",
  );
  const scope = workspaces.catalogScope(original.workspaceId);
  assert.ok(scope && "projectId" in scope);
  const owned = host.projectSnapshot.projects[0];
  assert.ok(owned);
  owned.name = "Desktop rename";
  await sessions.refreshProjects();
  assert.equal(workspaces.get(original.workspaceId)?.title, "Desktop rename");
  const compatibleState = readFileSync(data.path("workspaces.json"), "utf8");
  const peer = (await peerEndpoint(
    "POST",
    new URL("http://localhost/api/peer/v1/workspaces"),
    { path: root, title: "Remote project" },
    workspaces,
    rpc,
    "test-epoch",
    "0.26.0",
  )) as { workspaceId: string };
  assert.equal(workspaces.get(peer.workspaceId)?.projectId, "created");
  assert.equal(workspaces.get(peer.workspaceId)?.title, "Remote project");
  assert.equal(readFileSync(data.path("workspaces.json"), "utf8"), compatibleState);
  await call("workspace/rename", { workspaceId: original.workspaceId, title: "Web rename" });
  assert.equal(
    host.projectSnapshot.projects.find((project) => project.id === "owned")?.name,
    "Web rename",
  );
  const history = structuredClone(selected.turns);
  await call("workspace/delete", { workspaceId: original.workspaceId });
  assert.equal(workspaces.ownerOf("selected"), undefined);
  assert.equal(workspaces.ownerOf("migrated"), undefined);
  assert.ok(existsSync(cwd));
  assert.deepEqual(selected.turns, history);
  const after = (await call("session/list")) as { items: Array<{ sessionId: string }> };
  assert.ok(after.items.some((item) => item.sessionId === selected.id));
});

it("gives a shared native root to its dedicated project and keeps the other registered roots", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-native-project-roots-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const shared = join(root, "shared");
  const extra = join(root, "extra");
  const host = new FakeChHost();
  host.projectSnapshot.nativeProjects = true;
  host.projectSnapshot.projects = [
    { id: "multi", name: "Multi", rootPaths: [root, shared, extra] },
    { id: "dedicated", name: "Dedicated", rootPaths: [shared] },
  ];
  host.add("via-extra", extra, "Extra", false);
  host.add("via-shared", shared, "Shared", false);
  host.projectSnapshot.projectless = [];
  const data = new DataDir(join(root, "web"));
  const workspaces = new Workspaces(data, root, true);
  const sessions = new ChSessions(host, workspaces, new EventHub(data.root));
  t.after(() => sessions.close());
  await sessions.refreshProjects();
  assert.equal(workspaces.ownerOf("via-shared")?.projectId, "dedicated");
  assert.equal(workspaces.ownerOf("via-extra")?.projectId, "multi");
  const multi = workspaces.byPath(root);
  assert.ok(multi);
  const scope = workspaces.catalogScope(multi.workspaceId);
  assert.ok(scope && "projectId" in scope);
  assert.deepEqual(scope.rootPaths, [root, extra]);
});

it("selects an equally ranked native root by creation time and ID regardless of sidebar order", () => {
  const projects = [
    { id: "z-later", name: "Later", rootPaths: ["/shared"], createdAt: 20 },
    { id: "a-first", name: "First A", rootPaths: ["/shared"], createdAt: 10 },
    { id: "b-first", name: "First B", rootPaths: ["/shared"], createdAt: 10 },
  ];
  for (const ordered of [projects, [...projects].reverse()]) {
    const snapshot = clientWorkspaceSnapshotSchema.parse({
      projects: ordered,
      assignments: {},
      projectless: [],
      pinned: [],
    });
    assert.equal(nativeProjectRootOwners(snapshot.projects).get("/shared")?.projectId, "b-first");
  }
  const olderHost = projects.map(({ id, name, rootPaths }) => ({ id, name, rootPaths }));
  assert.equal(nativeProjectRootOwners(olderHost).get("/shared")?.projectId, "z-later");
});

it("moves sessions between native projects only after Codex confirms, keeping Web order", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-native-project-move-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const alphaRoot = join(root, "alpha");
  const betaRoot = join(root, "beta");
  const host = new FakeChHost();
  host.projectSnapshot.nativeProjects = true;
  host.projectSnapshot.projects = [
    { id: "alpha", name: "Alpha", rootPaths: [alphaRoot] },
    { id: "beta", name: "Beta", rootPaths: [betaRoot] },
  ];
  const first = host.add("first", alphaRoot, "First", false);
  first.projectId = "alpha";
  host.add("second", alphaRoot, "Second", false).projectId = "alpha";
  host.add("other", betaRoot, "Other", false).projectId = "beta";
  // A project ID Codex no longer lists falls back to the project holding the cwd.
  host.add("stale", betaRoot, "Stale", false).projectId = "gone";
  host.projectSnapshot.projectless = [];
  const data = new DataDir(join(root, "web"));
  const workspaces = new Workspaces(data, alphaRoot, true);
  const sessions = new ChSessions(host, workspaces, new EventHub(data.root));
  t.after(() => sessions.close());
  let rejectUpdate = false;
  let staleRefresh: Promise<void> | undefined;
  let holdCatalog = false;
  const catalogCaptured = Promise.withResolvers<undefined>();
  const releaseCatalog = Promise.withResolvers<undefined>();
  t.after(() => releaseCatalog.resolve(undefined));
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "codexhost/thread/catalog/read" && holdCatalog) {
      holdCatalog = false;
      const snapshot = await request<T>(method, params);
      catalogCaptured.resolve(undefined);
      await releaseCatalog.promise;
      return snapshot;
    }
    if (method === "thread/metadata/update") {
      host.requests.push({ method, params: structuredClone(params) });
      if (rejectUpdate) throw new Error("Project assignment failed");
      assert.equal(params.threadId, first.id);
      holdCatalog = true;
      staleRefresh = sessions.refreshProjects();
      await catalogCaptured.promise;
      first.projectId = String(params.projectId);
      return { thread: structuredClone(first) } as T;
    }
    return request<T>(method, params);
  };
  const rpc = new RpcRegistry();
  const streams = new StreamRegistry();
  workspaces.register(
    rpc,
    streams,
    nativeProjectCommands(
      host,
      workspaces,
      () => sessions.refreshProjects(),
      (sessionId, projectId) => sessions.assignNativeProject(sessionId, projectId),
    ),
  );
  sessions.register(rpc, streams);
  const dispatch = (method: string, params = {}) =>
    rpc.dispatch(method, { args: { request: params } });
  await dispatch("session/list");
  const alpha = workspaces.byPath(alphaRoot);
  const beta = workspaces.byPath(betaRoot);
  assert.ok(alpha && beta);
  assert.equal(workspaces.ownerOf("stale")?.workspaceId, beta.workspaceId);
  const moves = () => host.requests.filter((entry) => entry.method === "thread/metadata/update");

  const [top, bottom] = alpha.sessionIds;
  assert.ok(top && bottom);
  const reorder = await dispatch("workspace/insertSessionBefore", {
    workspaceId: alpha.workspaceId,
    sessionId: bottom,
    beforeSessionId: top,
  });
  assert.ok(reorder.ok);
  assert.equal(moves().length, 0, "Reordering inside a project does not reassign it");
  await sessions.refreshProjects();
  assert.deepEqual(workspaces.get(alpha.workspaceId)?.sessionIds, [bottom, top]);

  rejectUpdate = true;
  const rejected = await dispatch("workspace/insertSessionBefore", {
    workspaceId: beta.workspaceId,
    sessionId: "first",
  });
  assert.equal(rejected.ok, false);
  assert.equal(workspaces.ownerOf("first")?.workspaceId, alpha.workspaceId);
  assert.ok(!workspaces.get(beta.workspaceId)?.sessionIds.includes("first"));

  rejectUpdate = false;
  const moved = await dispatch("workspace/insertSessionBefore", {
    workspaceId: beta.workspaceId,
    sessionId: "first",
    beforeSessionId: "other",
  });
  assert.ok(moved.ok, moved.ok ? undefined : moved.error.message);
  assert.deepEqual(moves().at(-1)?.params, { threadId: "first", projectId: "beta" });
  const placed = () => workspaces.list().filter((item) => item.sessionIds.includes("first"));
  assert.deepEqual(
    placed().map((item) => item.workspaceId),
    [beta.workspaceId],
  );
  const betaIds = workspaces.get(beta.workspaceId)?.sessionIds ?? [];
  assert.ok(betaIds.indexOf("first") < betaIds.indexOf("other"));
  assert.ok(staleRefresh);
  releaseCatalog.resolve(undefined);
  await staleRefresh;
  assert.deepEqual(
    placed().map((item) => item.workspaceId),
    [beta.workspaceId],
    "A catalog snapshot read before confirmation cannot undo the move",
  );
  assert.deepEqual(workspaces.get(beta.workspaceId)?.sessionIds, betaIds);
  await sessions.refreshProjects();
  assert.deepEqual(
    placed().map((item) => item.workspaceId),
    [beta.workspaceId],
    "The confirmed assignment survives a refresh",
  );
  assert.deepEqual(workspaces.get(beta.workspaceId)?.sessionIds, betaIds);
});

it("retries an unconfirmed project assignment on the started Thread without starting another", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-native-project-assign-retry-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const alphaRoot = join(root, "alpha");
  const betaRoot = join(root, "beta");
  const host = new FakeChHost();
  host.projectSnapshot.nativeProjects = true;
  host.projectSnapshot.projects = [
    { id: "alpha", name: "Alpha", rootPaths: [alphaRoot] },
    { id: "beta", name: "Beta", rootPaths: [betaRoot] },
  ];
  host.add("existing", alphaRoot, "Existing", false).projectId = "alpha";
  host.projectSnapshot.projectless = [];
  const data = new DataDir(join(root, "web"));
  const workspaces = new Workspaces(data, alphaRoot, true);
  const sessions = new ChSessions(host, workspaces, new EventHub(data.root));
  t.after(() => sessions.close());
  let rejectUpdate = true;
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "thread/metadata/update") {
      host.requests.push({ method, params: structuredClone(params) });
      if (rejectUpdate) throw new Error("Project assignment failed");
      const row = host.threads.get(String(params.threadId));
      assert.ok(row);
      row.projectId = String(params.projectId);
      return { thread: structuredClone(row) } as T;
    }
    return request<T>(method, params);
  };
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  const dispatch = (method: string, params = {}) =>
    rpc.dispatch(method, { args: { request: params } });
  await dispatch("session/list");
  const beta = workspaces.byPath(betaRoot);
  assert.ok(beta);
  const draft = await dispatch("session/create", { cwd: alphaRoot, workspaceId: beta.workspaceId });
  assert.ok(draft.ok);
  const { sessionId } = draft.value as { sessionId: string };
  const prompt = (requestId: string) =>
    dispatch("session/prompt", {
      sessionId,
      requestId,
      content: [{ type: "text", text: "hello" }],
      mode: "queue",
    });
  const count = (method: string) => host.requests.filter((entry) => entry.method === method).length;

  const failed = await prompt("send-1");
  assert.equal(failed.ok, false);
  assert.equal(count("thread/start"), 1);
  assert.equal(count("turn/start"), 0, "No message is sent before the project is confirmed");
  const created = [...host.threads.values()].find((row) => row.id.startsWith("canonical-"));
  assert.ok(created);
  const memberships = () =>
    workspaces.list().filter((workspace) => workspace.sessionIds.includes(created.id));
  await sessions.refreshProjects();
  assert.deepEqual(
    memberships().map((workspace) => workspace.projectId),
    ["alpha"],
    "Before assignment, catalog refresh groups the Thread by its working directory",
  );

  rejectUpdate = false;
  const sent = await prompt("send-2");
  assert.ok(sent.ok, sent.ok ? undefined : sent.error.message);
  assert.equal(count("thread/start"), 1, "The retry reuses the started Thread");
  assert.equal(count("thread/metadata/update"), 2);
  assert.equal(count("turn/start"), 1);
  assert.equal(created.projectId, "beta");
  assert.deepEqual(
    memberships().map((workspace) => workspace.projectId),
    ["beta"],
  );
});

it("preserves mixed remote and native project workspace ordering without remote-read-only errors", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-native-remote-order-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const alphaRoot = join(root, "alpha");
  const betaRoot = join(root, "beta");
  const host = new FakeChHost();
  host.projectSnapshot.nativeProjects = true;
  host.projectSnapshot.projects = [
    { id: "alpha", name: "Alpha", rootPaths: [alphaRoot] },
    { id: "beta", name: "Beta", rootPaths: [betaRoot] },
  ];
  host.projectSnapshot.projectless = [];
  const moves: Array<{ projectId: string; beforeProjectId: string | null }> = [];
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "project/move") {
      const projectId = String(params.projectId);
      const beforeProjectId =
        params.beforeProjectId === null ? null : String(params.beforeProjectId);
      moves.push({ projectId, beforeProjectId });
      const items = host.projectSnapshot.projects;
      const moved = items.find((item) => item.id === projectId);
      assert.ok(moved);
      const rest = items.filter((item) => item.id !== projectId);
      const idx =
        beforeProjectId === null
          ? rest.length
          : rest.findIndex((item) => item.id === beforeProjectId);
      rest.splice(idx < 0 ? rest.length : idx, 0, moved);
      host.projectSnapshot.projects = rest;
      return {} as T;
    }
    if (method === "project/delete") {
      host.projectSnapshot.projects = host.projectSnapshot.projects.filter(
        (item) => item.id !== params.projectId,
      );
      return {} as T;
    }
    return request<T>(method, params);
  };
  const data = new DataDir(join(root, "web"));
  const workspaces = new Workspaces(data, alphaRoot, true);
  const sessions = new ChSessions(host, workspaces, new EventHub(data.root));
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  const streams = new StreamRegistry();
  workspaces.register(
    rpc,
    streams,
    nativeProjectCommands(
      host,
      workspaces,
      () => sessions.refreshProjects(),
      (sessionId, projectId) => sessions.assignNativeProject(sessionId, projectId),
    ),
  );
  sessions.register(rpc, streams);
  const call = async (method: string, params = {}) => {
    const reply = await rpc.dispatch(method, { args: { request: params } });
    assert.ok(reply.ok, reply.ok ? undefined : reply.error.message);
    return reply.value;
  };
  const remA = {
    workspaceId: "remote-workspace:a",
    path: "/remote/a",
    title: "Remote A",
    sessionIds: [],
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    remote: { hostId: "remote-peer:a", displayName: "Peer A", state: "connected" },
  };
  const remB = {
    workspaceId: "remote-workspace:b",
    path: "/remote/b",
    title: "Remote B",
    sessionIds: [],
    createdAt: new Date(0).toISOString(),
    updatedAt: new Date(0).toISOString(),
    remote: { hostId: "remote-peer:b", displayName: "Peer B", state: "connected" },
  };
  workspaces.setRemoteGroups([remA, remB]);
  await call("session/list");
  const alpha = workspaces.byPath(alphaRoot);
  const beta = workspaces.byPath(betaRoot);
  assert.ok(alpha && beta);
  assert.deepEqual(
    workspaces.list().map((w) => w.workspaceId),
    [remA.workspaceId, remB.workspaceId, alpha.workspaceId, beta.workspaceId],
  );

  // Native-to-native reorder delegates to Codex project/move without locking displayOrder.
  await call("workspace/insertBefore", {
    workspaceId: beta.workspaceId,
    beforeWorkspaceId: alpha.workspaceId,
  });
  assert.deepEqual(moves, [{ projectId: "beta", beforeProjectId: "alpha" }]);
  assert.deepEqual(
    workspaces.list().map((w) => w.workspaceId),
    [remA.workspaceId, remB.workspaceId, beta.workspaceId, alpha.workspaceId],
  );
  assert.equal(
    data.readJson<{ displayOrder?: string[] }>("workspaces.json", {}).displayOrder,
    undefined,
  );

  // Dragging a native project before a remote workspace updates displayOrder without project/move.
  await call("workspace/insertBefore", {
    workspaceId: alpha.workspaceId,
    beforeWorkspaceId: remA.workspaceId,
  });
  assert.equal(moves.length, 1);
  assert.deepEqual(
    workspaces.list().map((w) => w.workspaceId),
    [alpha.workspaceId, remA.workspaceId, remB.workspaceId, beta.workspaceId],
  );
  await sessions.refreshProjects();
  assert.deepEqual(
    workspaces.list().map((w) => w.workspaceId),
    [alpha.workspaceId, remA.workspaceId, remB.workspaceId, beta.workspaceId],
  );

  // Dragging a remote workspace before a native project succeeds without workspace/remote-read-only.
  await call("workspace/insertBefore", {
    workspaceId: remB.workspaceId,
    beforeWorkspaceId: alpha.workspaceId,
  });
  assert.equal(moves.length, 1);
  assert.deepEqual(
    workspaces.list().map((w) => w.workspaceId),
    [remB.workspaceId, alpha.workspaceId, remA.workspaceId, beta.workspaceId],
  );

  // Subsequent native-to-native drag syncs both Codex project/move and persisted displayOrder.
  await call("workspace/insertBefore", {
    workspaceId: beta.workspaceId,
    beforeWorkspaceId: alpha.workspaceId,
  });
  assert.deepEqual(moves.at(-1), { projectId: "beta", beforeProjectId: "alpha" });
  assert.deepEqual(
    workspaces.list().map((w) => w.workspaceId),
    [remB.workspaceId, beta.workspaceId, alpha.workspaceId, remA.workspaceId],
  );

  // Deleting a native project cleans its entry from displayOrder while keeping remote slots.
  await call("workspace/delete", { workspaceId: alpha.workspaceId });
  assert.deepEqual(data.readJson<{ displayOrder?: string[] }>("workspaces.json", {}).displayOrder, [
    remB.workspaceId,
    beta.workspaceId,
    remA.workspaceId,
  ]);
});

it("projectRootTitles: falls back to the full path when the basename is empty or conflicts", () => {
  const titles = projectRootTitles([
    { name: "app", rootPaths: ["/srv/app", "/"] },
    { name: "other", rootPaths: ["/a/other", "/b/dup", "/c/dup"] },
  ]);
  assert.equal(titles.get(resolve("/srv/app")), "app");
  assert.equal(titles.get(resolve("/")), resolve("/"), "an empty basename uses the full path");
  assert.equal(
    titles.get(resolve("/a/other")),
    "other",
    "a project's first root keeps the project name",
  );
  assert.equal(
    titles.get(resolve("/b/dup")),
    resolve("/b/dup"),
    "a conflicting folder name uses the full path",
  );
  assert.equal(titles.get(resolve("/c/dup")), resolve("/c/dup"));
  const sameName = projectRootTitles([
    { name: "app", rootPaths: ["/one", "/two"] },
    { name: "app", rootPaths: ["/three"] },
  ]);
  assert.equal(
    sameName.get(resolve("/one")),
    resolve("/one"),
    "duplicate project names disambiguate by path",
  );
  assert.equal(sameName.get(resolve("/three")), resolve("/three"));
  const unique = projectRootTitles([{ name: "app", rootPaths: ["/srv/app", "/srv/extra"] }]);
  assert.equal(unique.get(resolve("/srv/app")), "app");
  assert.equal(unique.get(resolve("/srv/extra")), "extra", "unique titles keep the folder name");
  // One folder listed by several projects is a single sidebar entry, not a title conflict.
  const shared = projectRootTitles([
    { name: "thesis", rootPaths: ["/docs/writing"] },
    { name: "chapter3", rootPaths: ["/docs/chapter3", "/docs/writing"] },
    { name: "chapter4", rootPaths: ["/docs/chapter4", "/docs/writing", "/docs/chapter3"] },
    { name: "another name for thesis", rootPaths: ["/docs/./writing"] },
  ]);
  assert.equal(
    shared.get(resolve("/docs/writing")),
    "thesis",
    "a folder keeps the name of the project it is the first root of",
  );
  assert.equal(shared.get(resolve("/docs/chapter3")), "chapter3");
  assert.equal(shared.get(resolve("/docs/chapter4")), "chapter4");
  assert.equal(shared.size, 3);
  const sharedExtra = projectRootTitles([
    { name: "one", rootPaths: ["/a/one", "/shared/notes"] },
    { name: "two", rootPaths: ["/b/two", "/shared/notes"] },
  ]);
  assert.equal(
    sharedExtra.get(resolve("/shared/notes")),
    "notes",
    "a folder that is only an extra root keeps its folder name",
  );
});

it("workspace mirror: native project roots follow the project order until reordered in Web", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-workspace-order-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = new DataDir(root);
  const workspaces = new Workspaces(data, root);
  const project = (name: string) => ({ name, rootPaths: [join(root, name)] });
  const web = workspaces.create(root).workspace;
  const rpc = new RpcRegistry();
  workspaces.register(rpc, new StreamRegistry());
  const idOf = (name: string) => workspaces.byPath(join(root, name))?.workspaceId;
  const reorder = (name: string, before: string) =>
    rpc.dispatch("workspace/insertBefore", {
      args: { request: { workspaceId: idOf(name), beforeWorkspaceId: idOf(before) } },
    });
  workspaces.syncReferencedSessions([], new Map(), new Set(), [project("c"), project("a")]);
  const titles = () => workspaces.list().map((workspace) => workspace.title);
  assert.deepEqual(titles(), ["c", "a", web.title], "project roots come first, in project order");
  assert.ok((await reorder("c", "a")).ok, "a no-op drop does not disable Desktop order");
  assert.ok((await reorder("c", "c")).ok, "a drop onto itself does not move the workspace");
  assert.deepEqual(titles(), ["c", "a", web.title]);
  const failSave = t.mock.method(data, "writeJson", () => {
    throw new Error("disk full");
  });
  assert.equal((await reorder("a", "c")).ok, false);
  assert.deepEqual(titles(), ["c", "a", web.title], "an unsuccessful drop does not change order");
  failSave.mock.restore();
  workspaces.syncReferencedSessions([], new Map(), new Set(), [
    project("b"),
    project("a"),
    project("c"),
  ]);
  assert.deepEqual(titles(), ["b", "a", "c", web.title], "a changed project order is followed");
  assert.deepEqual(
    new Workspaces(data, root).list().map((workspace) => workspace.title),
    titles(),
    "the order is saved",
  );
  const writes = t.mock.method(data, "writeJson");
  workspaces.syncReferencedSessions([], new Map(), new Set(), [
    project("b"),
    project("a"),
    project("c"),
  ]);
  assert.equal(writes.mock.callCount(), 0, "an unchanged order is not rewritten");
  writes.mock.restore();

  assert.ok((await reorder("c", "b")).ok);
  const reopened = new Workspaces(data, root);
  reopened.syncReferencedSessions([], new Map(), new Set(), [
    project("d"),
    project("a"),
    project("b"),
    project("c"),
  ]);
  assert.deepEqual(
    reopened.list().map((workspace) => workspace.title),
    ["c", "b", "a", web.title, "d"],
    "a Web reorder survives reopening and new roots append even if first in Desktop",
  );
});

it("workspace mirror: propagates a failed save without accepting the mirror", (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-workspace-save-failure-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const data = new DataDir(root);
  const workspaces = new Workspaces(data, root);
  const explicit = workspaces.create(root).workspace;
  const before = structuredClone(workspaces.list());
  const cwd = join(root, "project");
  const references = [{ sessionId: "thread", cwd, title: "Native" }];
  const groups = new Map([["thread", cwd]]);
  const writes = t.mock.method(data, "writeJson", () => {
    throw new Error("disk full");
  });
  assert.throws(() => workspaces.syncReferencedSessions(references, groups), /disk full/);
  assert.deepEqual(workspaces.list(), before);
  assert.equal(workspaces.byPath(cwd), undefined);
  assert.deepEqual(data.readJson("workspaces.json", { items: [] }).items, [explicit]);
  writes.mock.restore();
  workspaces.syncReferencedSessions(references, groups);
  assert.deepEqual(workspaces.ownerOf("thread")?.sessionIds, ["thread"]);
});

it("groups assigned worktrees under their GUI project without changing execution cwd", () => {
  const root = resolve("computer", "project");
  const snapshot = {
    projects: [{ id: "p", name: "Selected", rootPaths: [root] }],
    assignments: { assigned: "p" },
    projectless: ["unselected"],
  };
  assert.equal(
    projectGroupRoot(snapshot, "assigned", resolve("computer", "worktrees", "isolated")),
    root,
  );
  assert.equal(projectGroupRoot(snapshot, "nested", join(root, "subdirectory")), root);
  assert.equal(projectGroupRoot(snapshot, "unselected", join(root, "generated")), undefined);
  assert.equal(projectGroupRoot(snapshot, "unknown", `${root}-other`), undefined);
});

it("keeps an assigned Thread with its own project when its folder is another project's first root", () => {
  const home = resolve("computer", "chapter");
  const shared = resolve("computer", "shared");
  const extra = resolve("computer", "extra");
  const snapshot = {
    projects: [
      { id: "owner", name: "Owner", rootPaths: [shared] },
      { id: "chapter", name: "Chapter", rootPaths: [home, shared, extra] },
    ],
    assignments: { mine: "chapter", theirs: "owner", plain: "chapter" },
    projectless: [],
  };
  assert.equal(projectGroupRoot(snapshot, "mine", join(shared, "notes")), home);
  assert.equal(projectGroupRoot(snapshot, "theirs", shared), shared);
  assert.equal(
    projectGroupRoot(snapshot, "plain", extra),
    extra,
    "a root no project is named after stays its own Workspace",
  );
  assert.equal(
    projectGroupRoot(snapshot, "unassigned", shared),
    shared,
    "without an assignment the folder decides",
  );
});

it("uses existing Desktop routing without installing code, and does not retry rejected writes", async (t) => {
  const host = new FakeChHost();
  host.add("thread", "/workspace");
  const debuggerServer = await startFakeChDebugger(host);
  t.after(() => debuggerServer.close());
  const client = new DesktopChHostClient(debuggerServer.endpoint);
  t.after(() => client.close());
  const list = await client.request<{ data: Array<{ id: string }> }>("thread/list", {});
  assert.equal(list.data[0]?.id, "thread");
  assert.deepEqual(await client.projects(["thread"]), host.projectSnapshot);
  await assert.rejects(
    client.request("turn/start", { threadId: "missing", input: [] }),
    /Missing CH Thread/,
  );
  assert.equal(host.requests.filter((req) => req.method === "turn/start").length, 1);
  for (const { method } of Object.values(CLIENT_THREAD_SECTION_MUTATIONS)) {
    await assert.rejects(client.request(method, {}), /Unhandled CH fixture method/);
    assert.equal(host.requests.filter((req) => req.method === method).length, 1);
  }
  await assert.rejects(client.request("shell/execute", {}), /Unsupported CH method/);
});

it("archive and undo with single scope affect only the confirmed Thread", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-archive-single-"));
  const host = new FakeChHost();
  const parent = host.add("parent", root);
  const child = host.add("child", root);
  const futureChild = host.add("future-child", root);
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> =>
    method === "codexhost/thread/tree/read"
      ? ({ parents: { [child.id]: parent.id, [futureChild.id]: parent.id } } as T)
      : request<T>(method, params);
  const sessions = new ChSessions(
    host,
    new Workspaces(new DataDir(root), root),
    new EventHub(root),
  );
  t.after(async () => {
    await sessions.close();
    rmSync(root, { recursive: true, force: true });
  });
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  for (const [method, sessionId, expected] of [
    ["archiveSession", parent.id, [parent.id]],
    ["archiveSession", child.id, [child.id, parent.id]],
    ["unarchiveSession", parent.id, [child.id]],
  ] as const) {
    const result = await rpc.dispatch(`workspace/${method}`, {
      args: { request: { sessionId, scope: "single" } },
    });
    assert.deepEqual(result, { ok: true, value: { archivedSessionIds: expected } });
  }
  assert.deepEqual([...host.archivedIds], [child.id]);
  assert.ok(
    !host.requests.some(
      ({ method, params }) => method === "thread/archive" && params.threadId === futureChild.id,
    ),
  );
});

it("projects native archive confirmation through the legacy Desktop transport", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-desktop-archive-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = nativeCodex(new FakeChHost());
  const id = "native-desktop-archive";
  host.add(id, root).modelProvider = "openai";
  host.archivedIds.add(id);
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "thread/archive")
      throw Object.assign(new Error(`no rollout found for thread id ${id}`), { code: -32600 });
    return request<T>(method, params);
  };
  const debuggerServer = await startFakeChDebugger(host);
  t.after(() => debuggerServer.close());
  const client = new DesktopChHostClient(debuggerServer.endpoint);
  const workspaces = new Workspaces(new DataDir(root), root, true);
  const sessions = new ChSessions(client, workspaces, new EventHub(root));
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  assert.ok((await rpc.dispatch("session/list", { args: {} })).ok);
  assert.equal(workspaces.isArchived(id), false);
  assert.deepEqual(
    await rpc.dispatch("workspace/archiveSession", {
      args: { request: { sessionId: id } },
    }),
    { ok: true, value: { archivedSessionIds: [id] } },
  );
  assert.equal(workspaces.isArchived(id), true);
  assert.equal(host.requests.filter((r) => r.method === THREAD_ARCHIVE_CONFIRM_METHOD).length, 1);
});

it("forgets a native row the Host cannot load when archiving reports it absent", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-vanished-archive-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = nativeCodex(new FakeChHost());
  const id = "native-vanished-archive";
  host.add(id, root).modelProvider = "openai";
  const debuggerServer = await startFakeChDebugger(host);
  t.after(() => debuggerServer.close());
  const client = new DesktopChHostClient(debuggerServer.endpoint);
  const workspaces = new Workspaces(new DataDir(root), root, true);
  const sessions = new ChSessions(client, workspaces, new EventHub(root));
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  assert.ok((await rpc.dispatch("session/list", { args: {} })).ok);
  // The row was listed, but the Host no longer knows the Thread at all.
  host.threads.delete(id);
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if ((method === "thread/archive" || method === "thread/read") && params.threadId === id)
      throw Object.assign(new Error(`thread not loaded: ${params.threadId}`), { code: -32600 });
    return request<T>(method, params);
  };
  assert.deepEqual(
    await rpc.dispatch("workspace/archiveSession", {
      args: { request: { sessionId: id } },
    }),
    { ok: true, value: { archivedSessionIds: [] } },
  );
  assert.ok(!host.requests.some(({ method }) => method === THREAD_ARCHIVE_CONFIRM_METHOD));
  const list = await rpc.dispatch("session/list", { args: {} });
  assert.ok(list.ok);
  assert.ok(
    !(list.value as { items: Array<{ sessionId: string }> }).items.some(
      (row) => row.sessionId === id,
    ),
  );
});

it("keeps the row when the Thread appears beyond the first catalog page", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-paged-archive-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = nativeCodex(new FakeChHost());
  const id = "native-paged-archive";
  host.add(id, root).modelProvider = "openai";
  const debuggerServer = await startFakeChDebugger(host);
  t.after(() => debuggerServer.close());
  const client = new DesktopChHostClient(debuggerServer.endpoint);
  const workspaces = new Workspaces(new DataDir(root), root, true);
  const events = new EventHub(root);
  const removed: unknown[] = [];
  const emit = events.emit.bind(events);
  events.emit = (event: string, ...args: unknown[]): void => {
    if (event === "api-session/removed") removed.push(args[0]);
    emit(event, ...args);
  };
  const sessions = new ChSessions(client, workspaces, events);
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  assert.ok((await rpc.dispatch("session/list", { args: {} })).ok);
  host.threads.delete(id);
  const filler = Array.from({ length: 19 }, (_, index) => ({
    id: `native-filler-${index}`,
    cwd: root,
    modelProvider: "openai",
    turns: [],
  }));
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if ((method === "thread/archive" || method === "thread/read") && params.threadId === id)
      throw Object.assign(new Error(`thread not loaded: ${params.threadId}`), { code: -32600 });
    if (method === "codexhost/thread/catalog/read" && params.includeArchived === true) {
      const cursor = (params.officialCursor as { live?: string | null } | undefined)?.live;
      if (cursor === "catalog-page-2")
        return {
          threads: [{ id, cwd: root, modelProvider: "openai", turns: [] }],
          ownership: [],
          officialCursor: { live: null, archived: null },
        } as T;
      if (cursor === undefined || cursor === null)
        return {
          threads: filler,
          ownership: [],
          officialCursor: { live: "catalog-page-2", archived: null },
        } as T;
    }
    return request<T>(method, params);
  };
  const result = await rpc.dispatch("workspace/archiveSession", {
    args: { request: { sessionId: id } },
  });
  assert.equal(result.ok, false);
  assert.equal(result.ok ? undefined : result.error.message, `thread not loaded: ${id}`);
  assert.equal(workspaces.isArchived(id), false);
  assert.deepEqual(removed, []);
});

it("keeps the row when the catalog scan does not complete", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-scan-fail-archive-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = nativeCodex(new FakeChHost());
  const id = "native-scan-fail-archive";
  host.add(id, root).modelProvider = "openai";
  const debuggerServer = await startFakeChDebugger(host);
  t.after(() => debuggerServer.close());
  const client = new DesktopChHostClient(debuggerServer.endpoint);
  const workspaces = new Workspaces(new DataDir(root), root, true);
  const events = new EventHub(root);
  const removed: unknown[] = [];
  const emit = events.emit.bind(events);
  events.emit = (event: string, ...args: unknown[]): void => {
    if (event === "api-session/removed") removed.push(args[0]);
    emit(event, ...args);
  };
  const sessions = new ChSessions(client, workspaces, events);
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  assert.ok((await rpc.dispatch("session/list", { args: {} })).ok);
  host.threads.delete(id);
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if ((method === "thread/archive" || method === "thread/read") && params.threadId === id)
      throw Object.assign(new Error(`thread not loaded: ${params.threadId}`), { code: -32600 });
    if (method === "codexhost/thread/catalog/read" && params.includeArchived === true) {
      const cursor = (params.officialCursor as { live?: string | null } | undefined)?.live;
      if (cursor === undefined || cursor === null)
        return {
          threads: [],
          ownership: [],
          officialCursor: { live: "catalog-page-2", archived: null },
        } as T;
      throw new Error("Catalog page unavailable");
    }
    return request<T>(method, params);
  };
  const result = await rpc.dispatch("workspace/archiveSession", {
    args: { request: { sessionId: id } },
  });
  assert.equal(result.ok, false);
  assert.equal(result.ok ? undefined : result.error.message, `thread not loaded: ${id}`);
  assert.equal(workspaces.isArchived(id), false);
  assert.deepEqual(removed, []);
});

it("keeps surfacing the archive rejection while an unloadable Thread is still catalogued", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-unloadable-archive-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = nativeCodex(new FakeChHost());
  const id = "native-unloadable-archive";
  host.add(id, root).modelProvider = "openai";
  const debuggerServer = await startFakeChDebugger(host);
  t.after(() => debuggerServer.close());
  const client = new DesktopChHostClient(debuggerServer.endpoint);
  const workspaces = new Workspaces(new DataDir(root), root, true);
  const sessions = new ChSessions(client, workspaces, new EventHub(root));
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  assert.ok((await rpc.dispatch("session/list", { args: {} })).ok);
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if ((method === "thread/archive" || method === "thread/read") && params.threadId === id)
      throw Object.assign(new Error(`thread not loaded: ${params.threadId}`), { code: -32600 });
    return request<T>(method, params);
  };
  const result = await rpc.dispatch("workspace/archiveSession", {
    args: { request: { sessionId: id } },
  });
  assert.equal(result.ok, false);
  assert.equal(result.ok ? undefined : result.error.message, `thread not loaded: ${id}`);
  assert.equal(workspaces.isArchived(id), false);
  const list = await rpc.dispatch("session/list", { args: {} });
  assert.ok(list.ok);
  assert.ok(
    (list.value as { items: Array<{ sessionId: string }> }).items.some(
      (row) => row.sessionId === id,
    ),
  );
});

it("keeps the row when the absence probe fails with an unrelated error", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-probe-error-archive-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = nativeCodex(new FakeChHost());
  const id = "native-probe-error-archive";
  host.add(id, root).modelProvider = "openai";
  const debuggerServer = await startFakeChDebugger(host);
  t.after(() => debuggerServer.close());
  const client = new DesktopChHostClient(debuggerServer.endpoint);
  const workspaces = new Workspaces(new DataDir(root), root, true);
  const events = new EventHub(root);
  const removed: unknown[] = [];
  const emit = events.emit.bind(events);
  events.emit = (event: string, ...args: unknown[]): void => {
    if (event === "api-session/removed") removed.push(args[0]);
    emit(event, ...args);
  };
  const sessions = new ChSessions(client, workspaces, events);
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  assert.ok((await rpc.dispatch("session/list", { args: {} })).ok);
  host.threads.delete(id);
  const request = host.request.bind(host);
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    if (method === "thread/archive" && params.threadId === id)
      throw Object.assign(new Error(`thread not loaded: ${params.threadId}`), { code: -32600 });
    // The probe read fails transiently, not with the absence shape.
    if (method === "thread/read" && params.threadId === id) throw new Error("Host offline");
    return request<T>(method, params);
  };
  const result = await rpc.dispatch("workspace/archiveSession", {
    args: { request: { sessionId: id } },
  });
  assert.equal(result.ok, false);
  assert.equal(result.ok ? undefined : result.error.message, `thread not loaded: ${id}`);
  assert.equal(workspaces.isArchived(id), false);
  assert.ok(!host.requests.some(({ method }) => method === THREAD_ARCHIVE_CONFIRM_METHOD));
  assert.deepEqual(removed, []);
});

it("keeps a Thread created during an in-flight catalog read for its first history read", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "ch-first-history-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const host = new FakeChHost();
  host.add("existing", root);
  const events = new EventHub(root);
  const emitted = t.mock.method(events, "emit");
  const sessions = new ChSessions(host, new Workspaces(new DataDir(root), root), events);
  t.after(() => sessions.close());
  const rpc = new RpcRegistry();
  sessions.register(rpc, new StreamRegistry());
  assert.ok((await rpc.dispatch("session/list", { args: {} })).ok);
  // The next catalog read snapshots the Host before the first message creates a Thread,
  // then stays in flight past replacing the catalog.
  const request = host.request.bind(host);
  const projects = host.projects.bind(host);
  let releaseList!: () => void;
  const listHeld = new Promise<void>((resolve) => {
    releaseList = resolve;
  });
  let releaseProjects!: () => void;
  const projectsHeld = new Promise<void>((resolve) => {
    releaseProjects = resolve;
  });
  let replaced!: () => void;
  const catalogReplaced = new Promise<void>((resolve) => {
    replaced = resolve;
  });
  let holding = true;
  host.request = async <T>(method: string, params: Record<string, unknown>): Promise<T> => {
    const result = await request<T>(method, params);
    if (method === "codexhost/thread/catalog/read" && holding) await listHeld;
    return result;
  };
  host.projects = async () => {
    if (holding) {
      replaced();
      await projectsHeld;
    }
    return projects();
  };
  const staleList = rpc.dispatch("session/list", { args: {} });
  const draft = await rpc.dispatch("session/create", { args: { request: { cwd: root } } });
  assert.ok(draft.ok);
  const prompt = await rpc.dispatch("session/prompt", {
    args: {
      request: {
        sessionId: (draft.value as { sessionId: string }).sessionId,
        requestId: "first",
        content: [{ type: "text", text: "first message" }],
        mode: "queue",
      },
    },
  });
  assert.ok(prompt.ok, prompt.ok ? undefined : prompt.error.message);
  const created = [...host.threads.values()].find((row) => row.id !== "existing");
  assert.ok(created);
  releaseList();
  await catalogReplaced;
  holding = false;
  const history = rpc.dispatch("session/projections", {
    args: { request: { sessionId: created.id } },
  });
  releaseProjects();
  const result = await history;
  assert.ok(result.ok, result.ok ? undefined : result.error.message);
  assert.ok((await staleList).ok);
  assert.ok(
    !emitted.mock.calls.some(
      (call) => call.arguments[0] === "api-session/removed" && call.arguments[1] === created.id,
    ),
    "an external Thread created after the snapshot must not be removed by it",
  );
});
